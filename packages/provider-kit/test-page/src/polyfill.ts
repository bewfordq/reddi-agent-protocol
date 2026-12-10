// @solana/web3.js and the RAP packages use Node's Buffer; give the page one before they load.
import { Buffer } from "buffer";

const scope = globalThis as unknown as { Buffer?: typeof Buffer };
if (!scope.Buffer) scope.Buffer = Buffer;
