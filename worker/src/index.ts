// Portfolio demo backend: lets visitors of the Edit Room and story-map demos ask Claude about Shaadi ke Laddu.
// The key lives only in this Worker's secrets. The film data is bundled here, so visitors send just a short note.
// Spend cap: the API key belongs to a Claude Console workspace with a $200 monthly limit; past it, calls fail and we answer 503.
import Anthropic from "@anthropic-ai/sdk";
import film from "./shaadi.json";

interface Env {
  ANTHROPIC_API_KEY: string;
  LIMITS: KVNamespace;
  ALLOWED_ORIGINS: string;
  AI: Ai;
}

type Film = {
  geography: string;
  scenes: Record<string, string>;
  shots: Record<string, Record<string, unknown> & { cands?: { people: [string, string][]; props: [string, string][]; place: [string, string] | null } }>;
  cast: Record<string, { kind: string; description: string }>;
};
const F = film as unknown as Film;

const MODEL = "claude-haiku-5-5"; // owner's pick for the public demo
const MAX_NOTE = 600;
const MAX_PROMPT = 3000;
const HOUR = 3600;
const DAY = 86400;
// Keyframes: free FLUX.2 [klein] 4B on Workers AI. One per visitor a day, and a site-wide cap that keeps us inside
// the free 10,000 neurons a day (about 125 neurons a keyframe with four reference sheets).
const IMAGE_MODEL = "@cf/black-forest-labs/flux-2-klein-4b";
const SITE = "https://drocobeth.github.io/";
const SITE_DAILY_CAP = 60;
// Owner's site-wide caps: at most 3 Claude (Haiku) answers and 3 keyframes in any clock hour, across all visitors.
const CLAUDE_PER_HOUR = 3;
const IMAGES_PER_HOUR = 3;

// ponytail: KV counters are eventually consistent, so two visitors in the same second may both pass; at these prices
// that overshoot costs a fraction of a cent. A Durable Object would make the count exact if that ever matters.
async function takeHourlySlot(env: Env, kind: string, cap: number): Promise<boolean> {
  const key = `${kind}hour:` + new Date().toISOString().slice(0, 13);
  const used = Number((await env.LIMITS.get(key)) ?? 0);
  if (used >= cap) return false;
  await env.LIMITS.put(key, String(used + 1), { expirationTtl: 2 * HOUR });
  return true;
}

const SYSTEM = `You are the assistant inside the Edit Room, a film tool, answering a visitor on a public, read-only demo.
The film is Shaadi ke Laddu, a 1975 Indian wedding comedy made with AI video models. Use only the film data you are given;
if the visitor asks for something outside it, say so briefly. Write plain text, no markdown headings, under 250 words.
You cannot change any files here: describe what you would change.`;

function shotText(id: string): string {
  return `SHOT ${id}\n${JSON.stringify(F.shots[id], null, 1)}`;
}

// Builds the request for one visitor action, or returns an error message.
function task(path: string, b: Record<string, unknown>): string | { error: string } {
  const note = typeof b.note === "string" ? b.note.trim().slice(0, MAX_NOTE) : "";
  const target = typeof b.target === "string" ? b.target : "";
  if (path === "/edit-room") {
    // Generation would spend the owner's Higgsfield credits in the real Edit Room: never from the public demo.
    if (b.kind === "render" || b.kind === "make_sheet" || b.kind === "make_keyframe") return { error: "Rendering and picture generation are switched off in the public demo." };
    const ask = note ? `The visitor's note: ${note}` : "The visitor left no note: suggest the single most useful improvement.";
    if (b.kind === "rewrite_scene") {
      if (!(target in F.scenes)) return { error: "Unknown scene." };
      return `${ask}\n\nRewrite this section of the film's scene file following the note, keeping every fact, name and position consistent with the geography.\n\nGEOGRAPHY\n${F.geography}\n\nSECTION: ${target}\n${F.scenes[target]}`;
    }
    if (b.kind === "rewrite_shot") {
      if (!(target in F.shots)) return { error: "Unknown shot." };
      return `${ask}\n\nSay how you would change this shot. If any camera fields are listed under missing_camera, propose each one (shot size, angle, camera position, height, what it points at, lens in mm, movement, framing, focus) so it fits the geography and the shot's states.\n\nGEOGRAPHY\n${F.geography}\n\n${shotText(target)}`;
    }
    if (b.kind === "fix_graph") {
      const index = Object.entries(F.shots)
        .map(([id, s]) => `${id}: ${s.title ?? ""} | people: ${JSON.stringify(s.characters ?? [])} | props: ${JSON.stringify(s.props ?? [])}`)
        .join("\n");
      return `${ask}\n\nThe film's knowledge graph tracks who and what is in every shot, their states and relations. Using the shot index below, say which nodes, states or relations you would add or change, and why.\n\nSHOT INDEX\n${index}`;
    }
    return { error: "This button doesn't call Claude in the demo." };
  }
  if (path === "/check-prompt") {
    const prompt = typeof b.prompt === "string" ? b.prompt.trim().slice(0, MAX_PROMPT) : "";
    if (!(target in F.shots)) return { error: "Pick a shot." };
    if (prompt.length < 20) return { error: "Paste a prompt of at least a sentence." };
    return `Check this video prompt for shot ${target} against the shot's data, the way the film's gate does. List each problem on its own line, tagged:
LEAK (a person or prop named that is not in this shot), MISSING (a person in the shot the prompt never names),
STATE (a state written differently from the shot's states, or a must_not wording used), CARRY (who holds or wears what, not written as the data says).
End with one line: "Verdict: clear to generate" or "Verdict: fix first".

${shotText(target)}

CAST
${(F.shots[target].characters as string[] | undefined ?? []).map((n) => `${n}: ${F.cast[n]?.description ?? ""}`).join("\n")}

PROMPT
${prompt}`;
  }
  return { error: "Not found." };
}

function reply(body: unknown, status: number, origin: string): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      Vary: "Origin",
    },
  });
}

async function visitorKey(ip: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip)); // never store raw addresses
  return "ip:" + [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}


async function keyframe(req: Request, env: Env, b: Record<string, unknown>, origin: string): Promise<Response> {
  const target = typeof b.target === "string" ? b.target : "";
  const shot = F.shots[target];
  if (!shot) return reply({ error: "Pick a shot." }, 400, origin);
  const note = typeof b.note === "string" ? b.note.trim().slice(0, 200) : "";

  const visitor = "img:" + (await visitorKey(req.headers.get("CF-Connecting-IP") ?? "unknown")).slice(3);
  if (await env.LIMITS.get(visitor)) return reply({ error: "One keyframe a day per visitor. Please come back tomorrow." }, 429, origin);
  const today = "imgcount:" + new Date().toISOString().slice(0, 10);
  const used = Number((await env.LIMITS.get(today)) ?? 0);
  if (used >= SITE_DAILY_CAP) return reply({ error: "Today's free keyframes are used up. Please try tomorrow." }, 429, origin);
  if (!(await takeHourlySlot(env, "img", IMAGES_PER_HOUR))) return reply({ error: "This hour's 3 free keyframes are taken. Please try again later." }, 429, origin);
  await env.LIMITS.put(visitor, "1", { expirationTtl: DAY });
  await env.LIMITS.put(today, String(used + 1), { expirationTtl: 2 * DAY }); // ponytail: KV count is approximate; the cap sits well under the free allowance

  // References: the people the frame description names (else the first two in the shot), then the place, then props; at most 4.
  // Handing the model every guest made it line them all up (first test, S3.4), so only the named ones go in.
  const c = shot.cands ?? { people: [], props: [], place: null };
  const frame = String(shot.first_frame ?? "").toLowerCase();
  const named = c.people.filter(([n]) => frame.includes(n.toLowerCase()));
  const refs = [...(named.length ? named : c.people.slice(0, 2)), ...(c.place ? [c.place] : []), ...c.props].slice(0, 4);
  const form = new FormData();
  for (const [i, [, path]] of refs.entries()) {
    const r = await fetch(SITE + path);
    if (r.ok) form.append(`input_image_${i}`, await r.blob());
  }
  const who = refs.map(([name], i) => `Image ${i} shows ${name}: keep it exactly as shown.`).join(" ");
  const prompt = [
    shot.first_frame ? `Framing, exactly as described: ${shot.first_frame}.` : "",
    `A still frame from Shaadi ke Laddu, a 1975 Indian wedding comedy film. Shot ${target}: ${shot.title ?? ""}.`,
    shot.place ? `Place: ${shot.place}.` : "",
    who,
    "Show only the people the framing describes; do not line people up for a group photo.",
    note ? `Visitor's note: ${note}.` : "",
    "Photoreal and cinematic, warm afternoon light, 16:9 landscape. No text, no letters, no watermark.",
  ].join(" ").slice(0, 1800);
  form.append("prompt", prompt);
  form.append("width", "1024");
  form.append("height", "576");

  try {
    const body = new Response(form);
    // ponytail: multipart input is not in the generated Ai types yet
    const out = (await (env.AI as unknown as { run: (m: string, i: unknown) => Promise<{ image?: string }> }).run(IMAGE_MODEL, {
      multipart: { body: body.body, contentType: body.headers.get("content-type") },
    }));
    if (!out.image) throw new Error("no image");
    return reply({ image: "data:image/jpeg;base64," + out.image, refs: refs.map(([n]) => n) }, 200, origin);
  } catch {
    await env.LIMITS.delete(visitor); // a failed paint doesn't use up the visitor's day
    return reply({ error: "The free image model is busy or out for today. Please try later." }, 503, origin);
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const origin = req.headers.get("Origin") ?? "";
    const ok = env.ALLOWED_ORIGINS.split(",").includes(origin);
    if (req.method === "OPTIONS") return reply(null, ok ? 204 : 403, ok ? origin : "");
    if (!ok) return reply({ error: "Not allowed." }, 403, "");
    if (req.method !== "POST") return reply({ error: "Use POST." }, 405, origin);

    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return reply({ error: "Bad request." }, 400, origin);
    }
    if (new URL(req.url).pathname === "/keyframe") return keyframe(req, env, body, origin);
    const t = task(new URL(req.url).pathname, body);
    if (typeof t !== "string") return reply(t, 400, origin);

    // One Claude call per visitor per hour (owner's limit). The key is set before the call so parallel clicks can't slip through.
    const key = await visitorKey(req.headers.get("CF-Connecting-IP") ?? "unknown");
    if (await env.LIMITS.get(key)) return reply({ error: "One question an hour per visitor. Please come back later." }, 429, origin);
    if (!(await takeHourlySlot(env, "claude", CLAUDE_PER_HOUR))) return reply({ error: "The demo has answered its 3 questions for this hour. Please try again later." }, 429, origin);
    await env.LIMITS.put(key, "1", { expirationTtl: HOUR });

    const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
    try {
      const msg = await client.messages.create({
        model: MODEL,
        max_tokens: 2000,
        output_config: { effort: "low" },
        system: SYSTEM,
        messages: [{ role: "user", content: t }],
      });
      if (msg.stop_reason === "refusal") return reply({ error: "Claude declined to answer this one." }, 200, origin);
      const text = msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim();
      return reply({ reply: text || "(no answer)" }, 200, origin);
    } catch (e) {
      await env.LIMITS.delete(key); // a failed call doesn't use up the visitor's hour
      if (e instanceof Anthropic.RateLimitError) return reply({ error: "The demo is busy. Try again in a minute." }, 503, origin);
      if (e instanceof Anthropic.APIError) return reply({ error: "The demo is resting right now (its monthly budget may be used up)." }, 503, origin);
      throw e;
    }
  },
};
