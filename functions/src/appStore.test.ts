// Tests for reading what the App Store signed. Nobody but Apple can sign as Apple, so these make three
// certificates of their own that look like Apple's, and say that their root is the one to trust.
// Run: npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, X509Certificate, type KeyObject } from "crypto";
import { readAppTransaction } from "./appStore";

// ---- Just enough of the format of certificates (DER) to make some --------------------------------

function der(tag: number, ...parts: Buffer[]): Buffer {
  const value = Buffer.concat(parts);
  const n = value.length;
  const length = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), value]);
}
const list = (...parts: Buffer[]) => der(0x30, ...parts);
const oid = (hex: string) => der(0x06, Buffer.from(hex, "hex"));
const nameOf = (name: string) => list(der(0x31, list(oid("550403"), der(0x0c, Buffer.from(name)))));
const time = (day: string) => der(0x18, Buffer.from(`${day.replaceAll("-", "")}000000Z`));
const ECDSA_WITH_SHA256 = list(oid("2a8648ce3d040302"));

const APP_STORE_MARK = "2a864886f76364060b01";
const VOUCHER_MARK = "2a864886f76364060201";

interface Holder { name: string; publicKey: KeyObject; privateKey: KeyObject }
const holder = (name: string): Holder => ({ name, ...generateKeyPairSync("ec", { namedCurve: "P-256" }) });

function certificate(
  subject: Holder,
  issuer: Holder,
  { mark, ca = false, until = "2030-01-01" }: { mark?: string; ca?: boolean; until?: string } = {}
): string {
  const extensions = [
    ...(ca ? [list(oid("551d13"), der(0x04, list(der(0x01, Buffer.from([0xff])))))] : []),
    ...(mark ? [list(oid(mark), der(0x04, der(0x05)))] : []),
  ];
  const body = list(
    der(0xa0, der(0x02, Buffer.from([2]))), // version 3
    der(0x02, Buffer.from([1])), // serial number
    ECDSA_WITH_SHA256,
    nameOf(issuer.name),
    list(time("2024-01-01"), time(until)),
    nameOf(subject.name),
    subject.publicKey.export({ type: "spki", format: "der" }),
    ...(extensions.length ? [der(0xa3, list(...extensions))] : [])
  );
  const signature = sign("sha256", body, issuer.privateKey);
  return list(body, ECDSA_WITH_SHA256, der(0x03, Buffer.from([0]), signature)).toString("base64");
}

// ---- What the App Store sends --------------------------------------------------------------------

const root = holder("Root");
const voucher = holder("Voucher");
const signer = holder("Signer");
const rootCertificate = certificate(root, root, { ca: true });
const voucherCertificate = certificate(voucher, root, { ca: true, mark: VOUCHER_MARK });
const signerCertificate = certificate(signer, voucher, { mark: APP_STORE_MARK });
const chain = [signerCertificate, voucherCertificate, rootCertificate];

const transaction = {
  bundleId: "com.cole.WorldGuide",
  receiptType: "Production",
  appTransactionId: "704312345678901234",
  originalPurchaseDate: Date.parse("2026-11-20"),
  receiptCreationDate: Date.parse("2026-12-01"),
};

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
function signed(content: object, { x5c = chain, key = signer.privateKey, alg = "ES256" } = {}): string {
  const text = `${encode({ alg, x5c })}.${encode(content)}`;
  return `${text}.${sign("sha256", Buffer.from(text), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

const trusted = new X509Certificate(Buffer.from(rootCertificate, "base64")).fingerprint256;
const read = (jws: unknown) => readAppTransaction(jws, trusted);
const isRefused = (jws: unknown, why: string) =>
  assert.throws(() => read(jws), { status: 400, code: "bad_app_transaction" }, why);

test("an app transaction from the App Store says whose copy of the app it is, and since when", () => {
  const theirs = { id: "704312345678901234", environment: "Production", firstDownload: Date.parse("2026-11-20") };
  assert.deepEqual(read(signed(transaction)), theirs);
  assert.deepEqual(read(signed({ ...transaction, receiptType: "Sandbox" })), { ...theirs, environment: "Sandbox" });
});

test("it has to be about this app and an Apple account", () => {
  isRefused(signed({ ...transaction, bundleId: "com.someone.Else" }), "another app");
  isRefused(signed({ ...transaction, receiptType: "Xcode" }), "made by Xcode");
  isRefused(signed({ ...transaction, receiptType: undefined }), "from nowhere");
  for (const appTransactionId of [undefined, "", "0", 704312345678901234, "../users/someone"]) {
    isRefused(signed({ ...transaction, appTransactionId }), `the ID ${appTransactionId}`);
  }
});

test("nothing in it can be changed", () => {
  const [header, , signature] = signed(transaction).split(".");
  isRefused([header, encode({ ...transaction, appTransactionId: "999999999999999999" }), signature].join("."), "another ID");
  isRefused([header, encode(transaction), ""].join("."), "no signature");
  isRefused([header, encode(transaction)].join("."), "two parts");
  isRefused(signed(transaction, { alg: "none" }), "a header that says it isn't signed");
  isRefused(signed(transaction, { key: holder("Signer").privateKey }), "signed with another key");
});

test("only Apple's root counts", () => {
  assert.throws(() => readAppTransaction(signed(transaction)), { status: 400 }, "this test's root isn't Apple's");
  const stranger = holder("Root");
  const strangers = [signerCertificate, certificate(voucher, stranger, { ca: true, mark: VOUCHER_MARK })];
  isRefused(signed(transaction, { x5c: [...strangers, certificate(stranger, stranger, { ca: true })] }), "a root of someone else");
  isRefused(signed(transaction, { x5c: [...strangers, rootCertificate] }), "a root that didn't vouch for it");
});

test("the certificates have to be the ones for the App Store, and valid when it signed", () => {
  const swap = (at: number, other: string) => signed(transaction, { x5c: chain.map((c, i) => (i === at ? other : c)) });
  isRefused(swap(0, certificate(signer, voucher)), "a signer for something else");
  isRefused(swap(0, certificate(signer, voucher, { mark: APP_STORE_MARK, until: "2026-01-01" })), "a signer that had run out");
  isRefused(swap(0, certificate(signer, holder("Voucher"), { mark: APP_STORE_MARK })), "a signer nobody vouches for");
  isRefused(swap(1, certificate(voucher, root, { ca: true })), "a voucher for something else");
  isRefused(swap(1, certificate(voucher, root, { mark: VOUCHER_MARK })), "a voucher that may not vouch");
  isRefused(signed(transaction, { x5c: chain.slice(0, 2) }), "two certificates");
  isRefused(signed({ ...transaction, receiptCreationDate: undefined }), "no date");
});

test("anything else is refused, not a crash", () => {
  for (const junk of [undefined, null, 5, {}, "", "a.b.c", "..", signed(transaction, { x5c: ["AAAA", "AAAA", "AAAA"] }), "x".repeat(30_000)]) {
    isRefused(junk, String(junk).slice(0, 20));
  }
});
