// `@redditech/agent-protocol/receipt-v2` imports node:crypto for its own
// signature check and hashing. The page uses only its validator and
// canonical form, and checks the signature itself, so these never run.
const unavailable = (name: string) => () => {
  throw new Error(`node:crypto ${name} is not available in the browser`);
};
export const createHash = unavailable("createHash");
export const createPublicKey = unavailable("createPublicKey");
export const createPrivateKey = unavailable("createPrivateKey");
export const verify = unavailable("verify");
export const sign = unavailable("sign");
export const randomBytes = unavailable("randomBytes");
export default { createHash, createPublicKey, createPrivateKey, verify, sign, randomBytes };
