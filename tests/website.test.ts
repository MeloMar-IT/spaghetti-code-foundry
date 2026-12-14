import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error plain ES modules of the website, without types
import { build } from "../website/build.mjs";
// @ts-expect-error plain ES modules of the website, without types
import { githubSlug, inline, makeSlugger, render } from "../website/lib/markdown.mjs";
// @ts-expect-error plain ES modules of the website, without types
import { splitDocument, summary } from "../website/lib/docs.mjs";

type Page = { url: string; html: string; title: string; description: string; noSitemap?: boolean };

describe("website Markdown", () => {
  it("makes GitHub's heading anchors, numbering duplicates", () => {
    expect(githubSlug("6. Automate with watchers")).toBe("6-automate-with-watchers");
    expect(githubSlug("The label pipeline: one label → plan + code → one pull request")).toBe("the-label-pipeline-one-label--plan--code--one-pull-request");
    expect(githubSlug("Self-repair (for admins)")).toBe("self-repair-for-admins");
    const slug = makeSlugger();
    expect([slug("Setup"), slug("Setup"), slug("Setup")]).toEqual(["setup", "setup-1", "setup-2"]);
  });

  it("escapes HTML and keeps code literal", () => {
    expect(inline("<script>alert(1)</script> and `<b>`")).toBe("&lt;script&gt;alert(1)&lt;/script&gt; and <code>&lt;b&gt;</code>");
    expect(render("```html\n<b>x</b>\n```")).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(inline("[x](javascript:alert(1))")).toContain('href="#"');
  });

  it("drops the closing # of a heading and reads table separators", () => {
    const heads = (md: string) => splitDocument(md, { base: "/x/" }).pages.map((p: { title: string }) => p.title);
    expect(heads("# A  title  ###  \n\n## C# and F# #\n")).toEqual(["A  title", "C# and F#"]);
    expect(render(`## Long${" ".repeat(5000)}x`)).toContain("<h2");
    for (const sep of ["|---|---|", " :--- | ---: ", "---|:--:|  "]) expect(render(`a | b\n${sep}\n1 | 2`)).toContain("<table");
    expect(render("a | b\n|--|x|\n1 | 2")).not.toContain("<table");
  }, 5000);

  it("reads code spans and unclosed brackets at once", () => {
    expect(inline("`a` ``b ` c`` ```d` e")).toBe("<code>a</code> <code>b ` c</code> <code>``d</code> e");
    expect(inline("[x [y]](u) [open")).toBe('<a href="u">x [y]</a> [open');
    expect(inline("`".repeat(20000))).toContain("`");
    expect(inline("[".repeat(20000))).toContain("[[");
  }, 5000);

  it("renders nested lists, tables and links with a rewritten target", () => {
    const html = render("- a\n  - b\n- c\n\n| A | B |\n|---|---|\n| `x\\|y` | [l](DESIGN.md) |", { href: (u: string) => (u === "DESIGN.md" ? "/design/" : u) });
    expect(html).toMatch(/<li>a\n<ul>\n<li>b<\/li>\n<\/ul><\/li>/);
    expect(html).toContain('<th scope="col">A</th>');
    expect(html).toContain('<a href="/design/">l</a>');
  });

  it("splits a document by chapter and keeps every anchor", () => {
    const doc = "# T\n\nIntro.\n\n## 1. One\n\nText.\n\n### Part\n\n```\n## not a heading\n```\n\n## 2. Two\n\nMore.";
    const { pages, anchors } = splitDocument(doc, { base: "/g/" });
    expect(pages.map((p: { url: string }) => p.url)).toEqual(["/g/", "/g/1-one/", "/g/2-two/"]);
    expect(anchors.get("part")).toBe("/g/1-one/#part");
    expect(anchors.get("2-two")).toBe("/g/2-two/");
    expect(anchors.has("not-a-heading")).toBe(false);
  });

  it("summarises the first real paragraph within the limit", () => {
    const s = summary(`# T\n\n- list\n\n${"word ".repeat(60)}`);
    expect(s.length).toBeLessThanOrEqual(155);
    expect(s.endsWith("…")).toBe(true);
  });
});

describe("website build", () => {
  let out: string;
  let pages: Page[];
  let problems: string[];
  beforeAll(() => {
    out = mkdtempSync(join(tmpdir(), "scf-site-"));
    ({ pages, problems } = build({ out, quiet: true, gitDates: false }));
  });
  afterAll(() => rmSync(out, { recursive: true, force: true }));

  it("links the trademark notice from the README, every footer and the licence FAQ", () => {
    const url = "https://github.com/MeloMar-IT/spaghetti-code-foundry/blob/main/TRADEMARKS.md";
    const notice = readFileSync(join(process.cwd(), "TRADEMARKS.md"), "utf8");
    for (const s of ["Spaghetti Code Foundry", "SCF", "logo", "https://github.com/MeloMar-IT/spaghetti-code-foundry/issues", "## Allowed", "## Not allowed", "based on", "unchanged", "another product or service"]) expect(notice).toContain(s);
    const readme = readFileSync(join(process.cwd(), "README.md"), "utf8");
    const license = readme.slice(readme.indexOf("## License")).split(/\n## /)[0];
    expect(license).toContain("](TRADEMARKS.md)");
    for (const p of pages) {
      const footer = /<footer[\s\S]*?<\/footer>/.exec(p.html)?.[0] ?? "";
      expect(footer, p.url).toContain(`<a href="${url}" rel="noopener">Trademarks</a>`);
    }
    const home = pages.find((p) => p.url === "/")!;
    const faq = home.html.slice(home.html.indexOf("<summary>What does it cost?</summary>"));
    const item = faq.slice(0, faq.indexOf("</details>"));
    expect(item).toContain(`href="${url}"`);
    expect(item).toContain("trademark notice</a>");
  });

  it("builds without a broken link, anchor, image or front matter", () => {
    expect(problems).toEqual([]);
  });

  it("shows the character only on the home page and the not-found page", () => {
    const withCharacter = pages.filter((p) => p.html.includes("/brand/character"));
    expect(withCharacter.map((p) => p.url).sort()).toEqual(["/", "/404.html"]);
    for (const p of withCharacter) {
      expect(p.html).toContain('<picture class="character">');
      expect(p.html).toMatch(/<source type="image\/webp" srcset="\/brand\/character-1x\.webp 1x, \/brand\/character-2x\.webp 2x">/);
      const img = p.html.match(/<img src="\/brand\/character-1x\.png"[^>]*>/)?.[0] ?? "";
      expect(img).toMatch(/\swidth="\d+"/);
      expect(img).toMatch(/\sheight="\d+"/);
      expect(img).toMatch(/\salt="[^"]{20,}"/);
    }
  });

  it("ships every character image it links to", () => {
    for (const url of ["/", "/404.html"]) {
      const html = pages.find((p) => p.url === url)!.html;
      const files = [...html.matchAll(/\/brand\/[\w.-]+/g)].map((m) => m[0]);
      expect(files.length).toBeGreaterThan(0);
      for (const f of files) expect(existsSync(join(out, f)), f).toBe(true);
    }
  });

  it("keeps every character image small and in the right format", () => {
    const dir = join(import.meta.dirname, "..", "website", "static", "brand");
    expect(readdirSync(dir).sort()).toEqual(["character-1x.png", "character-1x.webp", "character-2x.png", "character-2x.webp"]);
    for (const name of readdirSync(dir)) {
      const bytes = readFileSync(join(dir, name));
      expect(bytes.length, name).toBeLessThanOrEqual(150 * 1024);
      if (name.endsWith(".png")) expect(bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      else {
        expect(bytes.subarray(0, 4).toString("latin1")).toBe("RIFF");
        expect(bytes.subarray(8, 12).toString("latin1")).toBe("WEBP");
      }
    }
    const size = (n: string) => {
      const b = readFileSync(join(dir, n));
      return [b.readUInt32BE(16), b.readUInt32BE(20)];
    };
    const [w1, h1] = size("character-1x.png");
    expect(size("character-2x.png")).toEqual([w1 * 2, h1 * 2]);
    const home = pages.find((p) => p.url === "/")!.html;
    expect(home).toContain(`width="${w1}" height="${h1}"`);
  });

  it("still builds the features page from its content file", () => {
    const page = pages.find((p) => p.url === "/features/")!;
    expect(page.html).toContain("<h1>Features</h1>");
    expect(page.html).toContain("Home");
  });

  it("builds the privacy page with the facts and no mailto link", () => {
    const page = pages.find((p) => p.url === "/privacy/metrics/")!;
    expect(page.html.match(/<h1>/g)?.length).toBe(1);
    for (const fact of ["400 days", "metrics-share.json", "only one install", "35 days", "DELETE", "7 days"]) expect(page.html, fact).toContain(fact);
    expect(page.html).not.toContain("mailto:");
  });

  it("has the home page, the how-to section, every guide chapter and the reference pages", () => {
    const urls = pages.map((p) => p.url);
    for (const u of ["/", "/features/", "/privacy/metrics/", "/metrics/", "/how-to/", "/how-to/install/", "/how-to/sonarqube/", "/guide/", "/guide/1-start/", "/guide/14-ask-foundry/", "/flow-format/", "/design/", "/security/", "/lessons-learned/", "/404.html"]) expect(urls).toContain(u);
    expect(urls.filter((u) => u.startsWith("/how-to/") && u !== "/how-to/").length).toBeGreaterThanOrEqual(20);
    const guide = readFileSync(join(process.cwd(), "docs/USER_GUIDE.md"), "utf8");
    const chapters = [...guide.matchAll(/^## (\d+\..*)$/gm)].map((m) => `/guide/${githubSlug(m[1])}/`);
    for (const c of chapters) expect(urls).toContain(c);
  });

  it("gives every page a unique title, a description of at most 160 characters, a canonical URL and social tags", () => {
    const titles = new Set<string>();
    for (const p of pages) {
      const title = /<title>(.*?)<\/title>/.exec(p.html)?.[1] ?? "";
      expect(titles.has(title), `${p.url} repeats the title ${title}`).toBe(false);
      titles.add(title);
      const desc = /<meta name="description" content="([^"]*)">/.exec(p.html)?.[1].replace(/&[a-z#0-9]+;/g, "x") ?? "";
      expect(desc.length, p.url).toBeGreaterThan(50);
      expect(desc.length, p.url).toBeLessThanOrEqual(160);
      expect(p.html).toContain(`<link rel="canonical" href="https://spaghetti-code-foundry.com${p.url}">`);
      expect(p.html).toContain('<meta property="og:image"');
      expect(p.html).toContain('<link rel="apple-touch-icon" href="/apple-touch-icon.png">');
      expect(p.html.match(/<h1[\s>]/g)?.length, `${p.url} has one h1`).toBe(1);
    }
  });

  it("copies the Apple touch icon into the built site", () => {
    const icon = readFileSync(join(out, "apple-touch-icon.png"));
    expect(icon.equals(readFileSync(join(process.cwd(), "website/static/apple-touch-icon.png")))).toBe(true);
  });

  it("writes valid structured data:HowTo steps for the how-to guides, FAQ and software on the home page", () => {
    const ld = (p: Page) => [...p.html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
    const home = ld(pages.find((p) => p.url === "/")!);
    expect(home.map((o) => o["@type"])).toEqual(expect.arrayContaining(["WebSite", "SoftwareApplication", "FAQPage"]));
    const install = ld(pages.find((p) => p.url === "/how-to/install/")!).find((o) => o["@type"] === "HowTo");
    expect(install.step.length).toBeGreaterThanOrEqual(3);
    expect(ld(pages.find((p) => p.url === "/guide/1-start/")!).map((o) => o["@type"])).toContain("BreadcrumbList");
  });

  it("writes the sitemap, robots.txt, the search index, llms.txt and the domain file", () => {
    const sitemap = readFileSync(join(out, "sitemap.xml"), "utf8");
    for (const p of pages.filter((x) => !x.noSitemap)) expect(sitemap).toContain(`<loc>https://spaghetti-code-foundry.com${p.url}</loc>`);
    expect(sitemap).not.toContain("404");
    expect(readFileSync(join(out, "robots.txt"), "utf8")).toContain("Sitemap: https://spaghetti-code-foundry.com/sitemap.xml");
    expect(readFileSync(join(out, "CNAME"), "utf8").trim()).toBe("spaghetti-code-foundry.com");
    const index = JSON.parse(readFileSync(join(out, "search-index.json"), "utf8"));
    expect(index.some((e: { u: string }) => e.u === "/how-to/install/")).toBe(true);
    expect(readFileSync(join(out, "llms.txt"), "utf8")).toContain("/guide/");
    expect(readdirSync(join(out, "images"))).toContain("home.png");
    expect(readFileSync(join(out, "404.html"), "utf8")).toContain('content="noindex"');
  });
});
