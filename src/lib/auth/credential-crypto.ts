import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"

export function parseCredentialEncryptionKey(value?: string): Buffer | null {
  const encoded = value?.trim() ?? ""
  if (/^[a-f0-9]{64}$/i.test(encoded)) return Buffer.from(encoded, "hex")
  if (!/^[A-Za-z0-9+/]{43}=?$/.test(encoded)) return null
  const decoded = Buffer.from(encoded, "base64")
  return decoded.length === 32 ? decoded : null
}

export function getCopilotCredentialEncryptionKey(): Buffer | null {
  return parseCredentialEncryptionKey(
    process.env.COPILOT_API_CREDENTIAL_ENCRYPTION_KEY,
  )
}

export function encryptCopilotCredential(
  secret: string,
  key: Buffer,
  accountId: string,
  domain: string,
): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key, iv)
  cipher.setAAD(Buffer.from("copilot-account:v1:" + accountId + ":" + domain))
  const ciphertext = Buffer.concat([
    cipher.update(secret, "utf8"),
    cipher.final(),
  ])
  return (
    "v1:"
    + Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64")
  )
}

export function decryptCopilotCredential(
  envelope: string,
  key: Buffer,
  accountId: string,
  domain: string,
): string {
  if (!envelope.startsWith("v1:"))
    throw new Error("Invalid credential envelope")
  const packed = Buffer.from(envelope.slice(3), "base64")
  if (packed.length <= 28) throw new Error("Invalid credential envelope")
  const decipher = createDecipheriv("aes-256-gcm", key, packed.subarray(0, 12))
  decipher.setAAD(Buffer.from("copilot-account:v1:" + accountId + ":" + domain))
  decipher.setAuthTag(packed.subarray(12, 28))
  return Buffer.concat([
    decipher.update(packed.subarray(28)),
    decipher.final(),
  ]).toString("utf8")
}
