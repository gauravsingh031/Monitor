// Generates a development signing key for the extension and prints the manifest "key" and the resulting extension ID.
// The private key is written to the path given as argv[2] (keep it OUT of the repo; it is only needed to pack a .crx).
import { generateKeyPairSync, createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const der = publicKey.export({ type: 'spki', format: 'der' });
const id = [...createHash('sha256').update(der).digest().subarray(0, 16)]
  .map(b => String.fromCharCode(97 + (b >> 4)) + String.fromCharCode(97 + (b & 15))).join('');
if (process.argv[2]) writeFileSync(process.argv[2], privateKey.export({ type: 'pkcs8', format: 'pem' }));
console.log(JSON.stringify({ key: der.toString('base64'), id }));
