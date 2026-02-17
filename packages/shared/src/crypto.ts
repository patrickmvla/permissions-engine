import { timingSafeEqual as cryptoTimingSafeEqual } from "node:crypto";
import { ARGON2_CONFIG, getEnv, TOTP_CONFIG } from "./config.ts";

// ---------------------------------------------------------------------------
// Password hashing (Argon2id via Bun.password)
// ---------------------------------------------------------------------------

export async function hashPassword(password: string): Promise<string> {
	return Bun.password.hash(password, {
		algorithm: ARGON2_CONFIG.algorithm,
		memoryCost: ARGON2_CONFIG.memoryCost,
		timeCost: ARGON2_CONFIG.timeCost,
	});
}

export async function verifyPassword(
	password: string,
	hash: string,
): Promise<boolean> {
	return Bun.password.verify(password, hash);
}

// ---------------------------------------------------------------------------
// SHA-256
// ---------------------------------------------------------------------------

export async function sha256(data: string | Uint8Array): Promise<string> {
	const input =
		typeof data === "string" ? new TextEncoder().encode(data) : data;
	const digest = await crypto.subtle.digest(
		"SHA-256",
		input as Uint8Array<ArrayBuffer>,
	);
	return bufToHex(new Uint8Array(digest));
}

// ---------------------------------------------------------------------------
// ECDSA P-256 (JWT signing)
// ---------------------------------------------------------------------------

export async function generateECDSAKeyPair(): Promise<CryptoKeyPair> {
	return crypto.subtle.generateKey(
		{ name: "ECDSA", namedCurve: "P-256" },
		true,
		["sign", "verify"],
	);
}

export async function signECDSA(
	privateKey: CryptoKey,
	data: Uint8Array,
): Promise<Uint8Array> {
	const signature = await crypto.subtle.sign(
		{ name: "ECDSA", hash: "SHA-256" },
		privateKey,
		data as Uint8Array<ArrayBuffer>,
	);
	return new Uint8Array(signature);
}

export async function verifyECDSA(
	publicKey: CryptoKey,
	signature: Uint8Array,
	data: Uint8Array,
): Promise<boolean> {
	return crypto.subtle.verify(
		{ name: "ECDSA", hash: "SHA-256" },
		publicKey,
		signature as Uint8Array<ArrayBuffer>,
		data as Uint8Array<ArrayBuffer>,
	);
}

export async function importECDSAPrivateKey(pem: string): Promise<CryptoKey> {
	const der = pemToDer(pem, "PRIVATE KEY");
	return crypto.subtle.importKey(
		"pkcs8",
		der,
		{ name: "ECDSA", namedCurve: "P-256" },
		false,
		["sign"],
	);
}

export async function importECDSAPublicKey(pem: string): Promise<CryptoKey> {
	const der = pemToDer(pem, "PUBLIC KEY");
	return crypto.subtle.importKey(
		"spki",
		der,
		{ name: "ECDSA", namedCurve: "P-256" },
		false,
		["verify"],
	);
}

// ---------------------------------------------------------------------------
// TOTP / HOTP (RFC 6238 / RFC 4226)
// ---------------------------------------------------------------------------

export function generateTOTPSecret(): string {
	const bytes = randomBytes(20);
	return base32Encode(bytes);
}

export async function generateTOTPCode(
	secret: string,
	time: number = Date.now(),
): Promise<string> {
	const counter = Math.floor(time / 1000 / TOTP_CONFIG.period);
	return generateHOTPCode(secret, counter);
}

export async function verifyTOTPCode(
	secret: string,
	code: string,
	time: number = Date.now(),
): Promise<boolean> {
	const counter = Math.floor(time / 1000 / TOTP_CONFIG.period);
	for (
		let i = counter - TOTP_CONFIG.window;
		i <= counter + TOTP_CONFIG.window;
		i++
	) {
		const expected = await generateHOTPCode(secret, i);
		if (timingSafeEqual(code, expected)) return true;
	}
	return false;
}

async function generateHOTPCode(
	secret: string,
	counter: number,
): Promise<string> {
	const secretBytes = base32Decode(secret);
	const counterBytes = new Uint8Array(8);
	const view = new DataView(counterBytes.buffer);
	view.setBigUint64(0, BigInt(counter));

	const key = await crypto.subtle.importKey(
		"raw",
		secretBytes.buffer as ArrayBuffer,
		{ name: "HMAC", hash: "SHA-1" },
		false,
		["sign"],
	);
	const hmac = new Uint8Array(
		await crypto.subtle.sign("HMAC", key, counterBytes),
	);

	const offset = (hmac.at(-1) ?? 0) & 0x0f;
	const dv = new DataView(hmac.buffer, hmac.byteOffset, hmac.byteLength);
	const binary = dv.getUint32(offset) & 0x7fffffff;

	const otp = binary % 10 ** TOTP_CONFIG.digits;
	return otp.toString().padStart(TOTP_CONFIG.digits, "0");
}

// ---------------------------------------------------------------------------
// Recovery codes
// ---------------------------------------------------------------------------

const RECOVERY_CHARSET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no ambiguous chars

export function generateRecoveryCodes(): string[] {
	const codes: string[] = [];
	for (let i = 0; i < TOTP_CONFIG.recoveryCodes; i++) {
		let code = "";
		const bytes = randomBytes(TOTP_CONFIG.recoveryCodeLength);
		for (let j = 0; j < TOTP_CONFIG.recoveryCodeLength; j++) {
			code += RECOVERY_CHARSET[(bytes[j] ?? 0) % RECOVERY_CHARSET.length];
		}
		codes.push(code);
	}
	return codes;
}

export async function hashRecoveryCode(code: string): Promise<string> {
	return Bun.password.hash(code, "bcrypt");
}

export async function verifyRecoveryCode(
	code: string,
	hash: string,
): Promise<boolean> {
	return Bun.password.verify(code, hash);
}

// ---------------------------------------------------------------------------
// AES-256-GCM (MFA secret encryption)
// ---------------------------------------------------------------------------

export async function encryptAESGCM(plaintext: string): Promise<string> {
	const env = getEnv();
	const keyMaterial = base64ToBuffer(env.MFA_ENCRYPTION_KEY);
	const key = await crypto.subtle.importKey(
		"raw",
		keyMaterial,
		"AES-GCM",
		false,
		["encrypt"],
	);
	const iv = randomBytes(12);
	const encoded = new TextEncoder().encode(plaintext);
	const ciphertext = new Uint8Array(
		await crypto.subtle.encrypt(
			{ name: "AES-GCM", iv: iv.buffer as ArrayBuffer },
			key,
			encoded,
		),
	);

	// Format: base64(iv + ciphertext)
	const combined = new Uint8Array(iv.length + ciphertext.length);
	combined.set(iv);
	combined.set(ciphertext, iv.length);
	return bytesToBase64(combined);
}

export async function decryptAESGCM(encrypted: string): Promise<string> {
	const env = getEnv();
	const keyMaterial = base64ToBuffer(env.MFA_ENCRYPTION_KEY);
	const key = await crypto.subtle.importKey(
		"raw",
		keyMaterial,
		"AES-GCM",
		false,
		["decrypt"],
	);
	const combined = base64ToBytes(encrypted);
	const iv = combined.slice(0, 12);
	const ciphertext = combined.slice(12);
	const decrypted = await crypto.subtle.decrypt(
		{ name: "AES-GCM", iv: iv.buffer as ArrayBuffer },
		key,
		ciphertext,
	);
	return new TextDecoder().decode(decrypted);
}

// ---------------------------------------------------------------------------
// Random bytes
// ---------------------------------------------------------------------------

export function randomBytes(length: number): Uint8Array {
	const bytes = new Uint8Array(length);
	crypto.getRandomValues(bytes);
	return bytes;
}

// ---------------------------------------------------------------------------
// HIBP password breach check (k-anonymity)
// ---------------------------------------------------------------------------

export async function isPasswordBreached(password: string): Promise<boolean> {
	try {
		const hash = (await sha256(password)).toUpperCase();
		const prefix = hash.slice(0, 5);
		const suffix = hash.slice(5);

		const response = await fetch(
			`https://api.pwnedpasswords.com/range/${prefix}`,
		);
		if (!response.ok) return false; // fail open
		const text = await response.text();
		return text.split("\n").some((line) => line.startsWith(suffix));
	} catch {
		return false; // fail open
	}
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function bufToHex(buf: Uint8Array): string {
	return Array.from(buf)
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

function pemToDer(pem: string, label: string): ArrayBuffer {
	const lines = pem
		.replace(`-----BEGIN ${label}-----`, "")
		.replace(`-----END ${label}-----`, "")
		.replace(/\s/g, "");
	return base64ToBuffer(lines);
}

/** Returns an ArrayBuffer suitable for Web Crypto APIs. */
function base64ToBuffer(b64: string): ArrayBuffer {
	const binary = atob(b64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes.buffer as ArrayBuffer;
}

function base64ToBytes(b64: string): Uint8Array {
	const binary = atob(b64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i++) {
		binary += String.fromCharCode(bytes[i] ?? 0);
	}
	return btoa(binary);
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Encode(data: Uint8Array): string {
	let bits = 0;
	let value = 0;
	let result = "";
	for (let i = 0; i < data.length; i++) {
		value = (value << 8) | (data[i] ?? 0);
		bits += 8;
		while (bits >= 5) {
			bits -= 5;
			result += BASE32_ALPHABET[(value >>> bits) & 0x1f];
		}
	}
	if (bits > 0) {
		result += BASE32_ALPHABET[(value << (5 - bits)) & 0x1f];
	}
	return result;
}

function base32Decode(encoded: string): Uint8Array {
	const cleaned = encoded.replace(/=+$/, "").toUpperCase();
	const output: number[] = [];
	let bits = 0;
	let value = 0;
	for (let i = 0; i < cleaned.length; i++) {
		const idx = BASE32_ALPHABET.indexOf(cleaned[i] ?? "");
		if (idx === -1) continue;
		value = (value << 5) | idx;
		bits += 5;
		if (bits >= 8) {
			bits -= 8;
			output.push((value >>> bits) & 0xff);
		}
	}
	return new Uint8Array(output);
}

function timingSafeEqual(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	const bufA = Buffer.from(a);
	const bufB = Buffer.from(b);
	return cryptoTimingSafeEqual(bufA, bufB);
}
