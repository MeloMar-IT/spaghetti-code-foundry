import { generateKeyPairSync, randomBytes } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { signSamlPost } from "@node-saml/node-saml/lib/saml-post-signing.js";

// Test helpers for the SAML plugin (#2056): a test identity provider (an RSA key made at test time) and signed answers. The values
// are fake. Timestamps are relative to the real clock, because node-saml reads the real clock.

export interface TestIdp {
  issuer: string;
  privateKey: string;
  publicKey: string;
}

export function makeTestIdp(issuer = "https://idp.example.invalid/metadata"): TestIdp {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    issuer,
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

/** The ID of the AuthnRequest in a redirect location. */
export function requestIdOf(location: string): string {
  const b64 = new URL(location).searchParams.get("SAMLRequest")!;
  const xml = inflateRawSync(Buffer.from(b64, "base64")).toString("utf8");
  const m = /\sID="([^"]+)"/.exec(xml);
  return m![1]!;
}

export interface AnswerParts {
  inResponseTo: string;
  audience?: string;
  /** null leaves the NameID out */
  nameId?: string | null;
  /** null or "" leaves the Issuer empty (the signature needs the element) */
  issuer?: string | null;
  assertionId?: string;
  /** milliseconds from now */
  notBeforeMs?: number;
  notOnOrAfterMs?: number;
  subjectNotOnOrAfterMs?: number;
  nameIdFormat?: string;
  attributes?: Record<string, string[]>;
  /** The top-level status URN; Success when left out (a Responder status is a provider fault, #2150) */
  status?: string;
  recipient?: string;
}

export const FINISH_URL = "http://127.0.0.1:8080/api/identity/finish";
export const ENTITY_ID = "https://foundry.example.invalid/saml";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const iso = (ms: number) => new Date(Date.now() + ms).toISOString();
let counter = 0;

/** The unsigned XML of a Response with one Assertion. */
export function answerXml(idp: TestIdp, p: AnswerParts): string {
  const id = p.assertionId ?? `_assertion${(counter += 1)}x${randomBytes(6).toString("hex")}`;
  const issuer = p.issuer === undefined ? idp.issuer : p.issuer;
  const attrs = Object.entries(p.attributes ?? {})
    .map(([name, values]) => `<saml:Attribute Name="${esc(name)}">${values.map((v) => `<saml:AttributeValue>${esc(v)}</saml:AttributeValue>`).join("")}</saml:Attribute>`)
    .join("");
  const nameId = p.nameId === undefined ? "person-1" : p.nameId;
  const nameIdXml = nameId === null ? "" : `<saml:NameID${p.nameIdFormat ? ` Format="${esc(p.nameIdFormat)}"` : ""}>${esc(nameId)}</saml:NameID>`;
  // a provider's error status comes without an assertion (node-saml reads the status only then), so it has none (#2150)
  const failed = p.status !== undefined && p.status !== "urn:oasis:names:tc:SAML:2.0:status:Success";
  const assertion = failed
    ? ""
    : `<saml:Assertion ID="${id}" Version="2.0" IssueInstant="${iso(0)}">` +
    `<saml:Issuer>${esc(issuer ?? "")}</saml:Issuer>` +
    `<saml:Subject>${nameIdXml}<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">` +
    `<saml:SubjectConfirmationData InResponseTo="${esc(p.inResponseTo)}" Recipient="${esc(p.recipient ?? FINISH_URL)}" NotOnOrAfter="${iso(p.subjectNotOnOrAfterMs ?? 300_000)}"/>` +
    `</saml:SubjectConfirmation></saml:Subject>` +
    `<saml:Conditions NotBefore="${iso(p.notBeforeMs ?? -5_000)}" NotOnOrAfter="${iso(p.notOnOrAfterMs ?? 300_000)}"><saml:AudienceRestriction><saml:Audience>${esc(p.audience ?? ENTITY_ID)}</saml:Audience></saml:AudienceRestriction></saml:Conditions>` +
    `<saml:AuthnStatement AuthnInstant="${iso(-1_000)}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>` +
    (attrs ? `<saml:AttributeStatement>${attrs}</saml:AttributeStatement>` : "") +
    `</saml:Assertion>`;
  return (
    `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_resp${id}" Version="2.0" IssueInstant="${iso(0)}" Destination="${esc(FINISH_URL)}" InResponseTo="${esc(p.inResponseTo)}">` +
    `<saml:Issuer>${esc(idp.issuer)}</saml:Issuer>` +
    `<samlp:Status><samlp:StatusCode Value="${esc(p.status ?? "urn:oasis:names:tc:SAML:2.0:status:Success")}"/></samlp:Status>` +
    assertion +
    `</samlp:Response>`
  );
}

const ASSERTION_XPATH = '/*[local-name(.)="Response"]/*[local-name(.)="Assertion"]';
const RESPONSE_XPATH = '/*[local-name(.)="Response"]';

/** Signs the assertion (and the Response when asked) with the test key; the result is the base64 form field. */
export function signAnswer(xml: string, idp: TestIdp, o: { assertion?: boolean; response?: boolean } = {}): string {
  const opts = { privateKey: idp.privateKey, signatureAlgorithm: "sha256" as const, digestAlgorithm: "sha256" };
  let out = xml;
  if (o.assertion ?? true) out = signSamlPost(out, ASSERTION_XPATH, opts);
  if (o.response ?? false) out = signSamlPost(out, RESPONSE_XPATH, opts);
  return Buffer.from(out, "utf8").toString("base64");
}

/** Changes text in the signed answer, which breaks the digest. */
export function tamper(b64: string, from: string, to: string): string {
  const xml = Buffer.from(b64, "base64").toString("utf8");
  if (!xml.includes(from)) throw new Error("tamper: text not found");
  return Buffer.from(xml.replace(from, to), "utf8").toString("base64");
}

/** Signature wrapping: a second, unsigned assertion for another person is put in front of the signed one. */
export function wrap(b64: string, evilName = "attacker"): string {
  const xml = Buffer.from(b64, "base64").toString("utf8");
  const at = xml.indexOf("<saml:Assertion ");
  const end = xml.indexOf("</saml:Assertion>") + "</saml:Assertion>".length;
  const evil = xml.slice(at, end).replace(/<ds:Signature[\s\S]*?<\/ds:Signature>/, "").replace(/<saml:NameID>[^<]*<\/saml:NameID>/, `<saml:NameID>${evilName}</saml:NameID>`).replace(/ID="[^"]*"/, 'ID="_evil"');
  return Buffer.from(xml.slice(0, at) + evil + xml.slice(at), "utf8").toString("base64");
}
