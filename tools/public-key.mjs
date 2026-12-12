// Export the build-time trust anchor from a maintainer's existing encrypted key.
// No private bytes or passphrases are written to the build directory.
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';

try {
  const {CN100_PUBLISH_KEY:path, CN100_PUBLISH_KEY_ID:keyId, CN100_PUBLISH_PASSPHRASE:passphrase} = process.env;
  const dest = process.argv[2];
  if (!path || !isAbsolute(path) || !/^prod-[a-zA-Z0-9_-]{1,48}$/.test(keyId) ||
      !passphrase || !dest || !isAbsolute(dest) || !dest.endsWith('.json'))
    throw new Error();
  const pem = readFileSync(path, 'utf8');
  if (!pem.startsWith('-----BEGIN ENCRYPTED PRIVATE KEY-----')) throw new Error();
  const key = createPrivateKey({key:pem, passphrase});
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails.namedCurve !== 'prime256v1') throw new Error();
  const spki = createPublicKey(key).export({format:'der', type:'spki'}).toString('base64');
  writeFileSync(dest, JSON.stringify({keyId, spki}) + '\n', {flag:'wx'});
  console.log('已导出登录器构建所需的公开密钥。');
} catch {
  console.error('请检查签发环境中的密钥、编号、口令和未被占用的 JSON 输出绝对路径。');
  process.exitCode = 1;
}
