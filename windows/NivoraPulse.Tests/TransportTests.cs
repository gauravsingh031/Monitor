using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Principal;
using NivoraPulse.Contracts;
using NivoraPulse.Receiver;
using static NivoraPulse.Tests.Json;

namespace NivoraPulse.Tests;

public class FrameCodecTests
{
    [Fact]
    public async Task Round_trips_frames_with_little_endian_length()
    {
        var ms = new MemoryStream();
        await FrameCodec.WriteFrameAsync(ms, new byte[] { 1, 2, 3 });
        Assert.Equal(new byte[] { 3, 0, 0, 0, 1, 2, 3 }, ms.ToArray());
        ms.Position = 0;
        Assert.Equal(new byte[] { 1, 2, 3 }, await FrameCodec.ReadFrameAsync(ms));
        Assert.Null(await FrameCodec.ReadFrameAsync(ms)); // clean EOF
    }

    [Fact]
    public async Task Rejects_oversized_and_truncated_frames()
    {
        await Assert.ThrowsAsync<InvalidDataException>(() => FrameCodec.ReadFrameAsync(new MemoryStream(new byte[] { 0xff, 0xff, 0xff, 0x7f })));
        await Assert.ThrowsAsync<EndOfStreamException>(() => FrameCodec.ReadFrameAsync(new MemoryStream(new byte[] { 10, 0, 0, 0, 1 })));
    }
}

public class PipeServerTests
{
    private const string A = "11111111-aaaa-bbbb-cccc-000000000001";

    private static async Task<NamedPipeClientStream> ConnectAsync(string pipe, string origin)
    {
        var c = new NamedPipeClientStream(".", pipe, PipeDirection.InOut, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
        await c.ConnectAsync(3000);
        await FrameCodec.WriteJsonAsync(c, new { type = "host-hello", origin, pid = 1 });
        return c;
    }

    private static async Task<System.Text.Json.JsonElement> Roundtrip(Stream s, byte[] request)
    {
        await FrameCodec.WriteFrameAsync(s, request);
        return Parse((await FrameCodec.ReadFrameAsync(s))!);
    }

    [Fact]
    public async Task End_to_end_over_a_named_pipe_with_allowed_origin()
    {
        using var db = new TempDb(); using var store = db.Open();
        var pipe = "pulse-test-" + Guid.NewGuid().ToString("N");
        var options = new ReceiverOptions { PipeName = pipe, AllowedExtensionIds = new HashSet<string> { "goodextensionid" } };
        using var cts = new CancellationTokenSource();
        var server = new PipeServer(options, new RequestHandler(store, () => T0.AddHours(1))).RunAsync(cts.Token);

        await using (var c = await ConnectAsync(pipe, "chrome-extension://goodextensionid/"))
        {
            Assert.Equal("host-ok", Parse((await FrameCodec.ReadFrameAsync(c))!).GetProperty("type").GetString());
            Assert.Equal(0, (await Roundtrip(c, Hello(A))).GetProperty("lastSeq").GetInt64());
            Assert.Equal(2, (await Roundtrip(c, Batch(A, 1, Event(A, 1), Event(A, 2)))).GetProperty("ackedSeq").GetInt64());
        }
        // "App disconnection": a brand-new connection (host restarted) sees the same state.
        await using (var c = await ConnectAsync(pipe, "chrome-extension://goodextensionid/"))
        {
            await FrameCodec.ReadFrameAsync(c);
            Assert.Equal(2, (await Roundtrip(c, Hello(A))).GetProperty("lastSeq").GetInt64());
        }
        cts.Cancel();
        await server.WaitAsync(TimeSpan.FromSeconds(5));
    }

    [Fact]
    public async Task Connection_from_an_unlisted_extension_is_refused()
    {
        using var db = new TempDb(); using var store = db.Open();
        var pipe = "pulse-test-" + Guid.NewGuid().ToString("N");
        var options = new ReceiverOptions { PipeName = pipe, AllowedExtensionIds = new HashSet<string> { "goodextensionid" } };
        using var cts = new CancellationTokenSource();
        var server = new PipeServer(options, new RequestHandler(store)).RunAsync(cts.Token);

        await using var c = await ConnectAsync(pipe, "chrome-extension://evilextensionid/");
        var reply = Parse((await FrameCodec.ReadFrameAsync(c))!);
        Assert.Equal("FORBIDDEN", reply.GetProperty("code").GetString());
        Assert.Equal(0, store.Count("events"));
        cts.Cancel();
        await server.WaitAsync(TimeSpan.FromSeconds(5));
    }

    [Fact]
    public async Task Service_mode_pipe_with_explicit_acl_serves_an_allowed_user_end_to_end()
    {
        using var db = new TempDb(); using var store = db.Open();
        var pipe = "pulse-test-" + Guid.NewGuid().ToString("N");
        var me = WindowsIdentity.GetCurrent().User!.Value;
        var options = new ReceiverOptions { PipeName = pipe, AllowedUserSids = [me] };
        using var cts = new CancellationTokenSource();
        var server = new PipeServer(options, new RequestHandler(store, () => T0.AddHours(1))).RunAsync(cts.Token);

        // several sequential connections prove that creating the 2nd..nth pipe instance with the ACL works
        for (var i = 0; i < 3; i++)
        {
            await using var c = new NamedPipeClientStream(".", pipe, PipeDirection.InOut, PipeOptions.Asynchronous, TokenImpersonationLevel.Anonymous);
            await c.ConnectAsync(3000);
            await FrameCodec.WriteJsonAsync(c, new { type = "host-hello", origin = "chrome-extension://x/", pid = 1 });
            Assert.Equal("host-ok", Parse((await FrameCodec.ReadFrameAsync(c))!).GetProperty("type").GetString());
            Assert.Equal(i, (await Roundtrip(c, Hello(A))).GetProperty("lastSeq").GetInt64()); // i events were stored by earlier connections
            await Roundtrip(c, Batch(A, i + 1, Event(A, i + 1)));
        }
        Assert.Equal(3, store.Count("events"));
        cts.Cancel();
        await server.WaitAsync(TimeSpan.FromSeconds(5));
    }

    [Fact]
    public void Pipe_acl_allows_only_system_the_service_account_and_listed_users_and_denies_network()
    {
        var listed = "S-1-5-21-1111111111-2222222222-3333333333-1001";
        var rules = PipeServer.BuildSecurity([listed]).GetAccessRules(true, false, typeof(SecurityIdentifier)).Cast<PipeAccessRule>().ToList();
        string Sid(WellKnownSidType t) => new SecurityIdentifier(t, null).Value;

        Assert.Contains(rules, r => r.AccessControlType == AccessControlType.Deny && r.IdentityReference.Value == Sid(WellKnownSidType.NetworkSid));
        Assert.Contains(rules, r => r.AccessControlType == AccessControlType.Allow && r.IdentityReference.Value == Sid(WellKnownSidType.LocalSystemSid));
        Assert.Contains(rules, r => r.AccessControlType == AccessControlType.Allow && r.IdentityReference.Value == WindowsIdentity.GetCurrent().User!.Value);
        var user = Assert.Single(rules, r => r.IdentityReference.Value == listed);
        Assert.True(user.PipeAccessRights.HasFlag(PipeAccessRights.ReadWrite));
        Assert.False(user.PipeAccessRights.HasFlag(PipeAccessRights.ChangePermissions));

        var allowed = rules.Where(r => r.AccessControlType == AccessControlType.Allow).Select(r => r.IdentityReference.Value).ToHashSet();
        foreach (var broad in new[] { WellKnownSidType.WorldSid, WellKnownSidType.AuthenticatedUserSid, WellKnownSidType.BuiltinUsersSid, WellKnownSidType.InteractiveSid })
            Assert.DoesNotContain(Sid(broad), allowed); // never "Everyone"/"Users"
    }
}
