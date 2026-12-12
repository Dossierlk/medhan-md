import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

function getEncryptionKey(value) {
  if (!value) throw new Error("SESSION_ENCRYPTION_KEY is required when B2 session backup is enabled");
  const key = /^[a-f0-9]{64}$/i.test(value)
    ? Buffer.from(value, "hex")
    : Buffer.from(value, "base64");
  if (key.length !== 32) {
    throw new Error("SESSION_ENCRYPTION_KEY must be 32 bytes (64 hex characters or base64)");
  }
  return key;
}

function encryptSnapshot(value, key) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(value), "utf8"),
    cipher.final()
  ]);
  return Buffer.from(JSON.stringify({
    version: 1,
    nonce: nonce.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: ciphertext.toString("base64")
  }));
}

function decryptSnapshot(payload, key) {
  const envelope = JSON.parse(payload.toString("utf8"));
  if (envelope.version !== 1) throw new Error("Unsupported session backup version");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.nonce, "base64"));
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(envelope.data, "base64")),
    decipher.final()
  ]);
  return JSON.parse(plaintext.toString("utf8"));
}

export function createSessionBackup({ directory, logger }) {
  const bucket = process.env.B2_BUCKET;
  const endpoint = process.env.B2_ENDPOINT;
  const region = process.env.B2_REGION;
  const keyId = process.env.B2_KEY_ID;
  const applicationKey = process.env.B2_APPLICATION_KEY;
  const enabled = Boolean(bucket || endpoint || region || keyId || applicationKey);

  if (!enabled) {
    return {
      enabled: false,
      restore: async () => {},
      backup: async () => {},
      close: async () => {}
    };
  }

  const key = getEncryptionKey(process.env.SESSION_ENCRYPTION_KEY);
  if (!bucket || !endpoint || !region || !keyId || !applicationKey) {
    throw new Error("B2 backup needs B2_BUCKET, B2_ENDPOINT, B2_REGION, B2_KEY_ID, and B2_APPLICATION_KEY");
  }

  const client = new S3Client({
    region,
    endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: keyId, secretAccessKey: applicationKey }
  });
  const objectKey = process.env.B2_OBJECT_KEY || "medhan-md/whatsapp-session.enc";
  let pending = Promise.resolve();

  async function listSessionFiles() {
    await mkdir(directory, { recursive: true });
    const names = await readdir(directory, { withFileTypes: true });
    const files = {};
    for (const entry of names) {
      if (!entry.isFile() || entry.name === ".DS_Store") continue;
      files[entry.name] = (await readFile(path.join(directory, entry.name))).toString("base64");
    }
    return files;
  }

  async function restore() {
    await mkdir(directory, { recursive: true });
    const existing = await readdir(directory);
    if (existing.length > 0) {
      logger.info("Local WhatsApp auth files found; skipping B2 restore");
      return;
    }

    try {
      const result = await client.send(new GetObjectCommand({
        Bucket: bucket,
        Key: objectKey
      }));
      const chunks = [];
      for await (const chunk of result.Body) chunks.push(chunk);
      const snapshot = decryptSnapshot(Buffer.concat(chunks), key);
      if (!snapshot.files || typeof snapshot.files !== "object") {
        throw new Error("Invalid WhatsApp session backup contents");
      }
      for (const [name, contents] of Object.entries(snapshot.files)) {
        if (path.basename(name) !== name || typeof contents !== "string") continue;
        await writeFile(path.join(directory, name), Buffer.from(contents, "base64"), { mode: 0o600 });
      }
      logger.info({ files: Object.keys(snapshot.files).length }, "WhatsApp session restored from encrypted B2 backup");
    } catch (error) {
      if (error.name === "NoSuchKey" || error.$metadata?.httpStatusCode === 404) {
        logger.info("No previous B2 session backup found; first WhatsApp pairing will create one");
        return;
      }
      throw error;
    }
  }

  function backup() {
    pending = pending.catch(() => {}).then(async () => {
      const files = await listSessionFiles();
      if (Object.keys(files).length === 0) return;
      const body = encryptSnapshot({ version: 1, savedAt: new Date().toISOString(), files }, key);
      await client.send(new PutObjectCommand({
        Bucket: bucket,
        Key: objectKey,
        Body: body,
        ContentType: "application/octet-stream",
        ServerSideEncryption: "AES256"
      }));
      logger.debug({ files: Object.keys(files).length }, "Encrypted WhatsApp session backup uploaded to B2");
    });
    return pending.catch((error) => {
      logger.error({ error: error.message }, "Could not back up WhatsApp session to B2");
      throw error;
    });
  }

  return {
    enabled: true,
    restore,
    backup,
    close: async () => {
      await pending.catch(() => {});
      client.destroy();
    }
  };
}
