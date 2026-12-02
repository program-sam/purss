import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import type { App } from "../app.ts";

/*
 * TEST ONLY: a software authenticator, enough of WebAuthn ("none" attestation, ES256) for the real verifier to check what
 * PURSS asks of a passkey: the challenge, the origin, the relying party and the counter.
 */

function cbor(value: unknown): Buffer {
  const head = (major: number, n: number) =>
    n < 24 ? Buffer.from([(major << 5) | n]) : n < 256 ? Buffer.from([(major << 5) | 24, n]) : Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
  if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === "string") return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (value instanceof Uint8Array) return Buffer.concat([head(2, value.length), Buffer.from(value)]);
  const entries = value instanceof Map ? [...value.entries()] : Object.entries(value as Record<string, unknown>);
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([k, v]) => [cbor(k), cbor(v)])]);
}

export type Claims = { origin?: string; rpId?: string; type?: string };

export class SoftwarePasskey {
  readonly credentialId = randomBytes(16);
  readonly id = this.credentialId.toString("base64url");
  #privateKey: KeyObject;
  #cose: Buffer;
  constructor() {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = publicKey.export({ format: "jwk" });
    this.#privateKey = privateKey;
    this.#cose = cbor(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, "base64url")], [-3, Buffer.from(jwk.y!, "base64url")]]));
  }

  /** What the device answers to a registration challenge. */
  registration(app: App, challenge: string, claims: Claims = {}): RegistrationResponseJSON {
    const authData = Buffer.concat([
      createHash("sha256").update(claims.rpId ?? app.config.rpId).digest(),
      Buffer.from([0x45]), // user present, user verified, attested credential data
      Buffer.alloc(4), Buffer.alloc(16), Buffer.from([0, this.credentialId.length]), this.credentialId, this.#cose,
    ]);
    const clientData = JSON.stringify({ type: claims.type ?? "webauthn.create", challenge, origin: claims.origin ?? app.config.publicOrigin, crossOrigin: false });
    return {
      id: this.id, rawId: this.id, type: "public-key", clientExtensionResults: {},
      response: { clientDataJSON: Buffer.from(clientData).toString("base64url"), attestationObject: cbor({ fmt: "none", attStmt: {}, authData }).toString("base64url"), transports: ["internal"] },
    };
  }

  /** What the device answers to a sign-in challenge, its signature counter at `counter`; `signWith` is another device's key. */
  assertion(app: App, challenge: string, counter: number, claims: Claims & { signWith?: SoftwarePasskey } = {}): AuthenticationResponseJSON {
    const authData = Buffer.concat([createHash("sha256").update(claims.rpId ?? app.config.rpId).digest(), Buffer.from([0x05]), Buffer.from([counter >>> 24, (counter >>> 16) & 255, (counter >>> 8) & 255, counter & 255])]);
    const clientData = Buffer.from(JSON.stringify({ type: claims.type ?? "webauthn.get", challenge, origin: claims.origin ?? app.config.publicOrigin, crossOrigin: false }));
    const key = (claims.signWith ?? this).#privateKey;
    const signature = sign("sha256", Buffer.concat([authData, createHash("sha256").update(clientData).digest()]), key);
    return {
      id: this.id, rawId: this.id, type: "public-key", clientExtensionResults: {},
      response: { authenticatorData: authData.toString("base64url"), clientDataJSON: clientData.toString("base64url"), signature: signature.toString("base64url") },
    };
  }
}
