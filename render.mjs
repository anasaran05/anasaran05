// Renders a GitHub contribution year as porcelain tiles (Sculta) on GitHub's dark background.
//   node render.mjs [login] [--data calendar.json] [--out contributions.png]
//   node render.mjs --check
// Needs Node 18+ and GITHUB_TOKEN (not needed with --data).
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { crc32, deflateSync, inflateSync } from "node:zlib";

const BACKGROUND = [13, 17, 23]; // GitHub dark, #0d1117
const LEVELS = ["NONE", "FIRST_QUARTILE", "SECOND_QUARTILE", "THIRD_QUARTILE", "FOURTH_QUARTILE"];
const HEIGHTS = [0.35, 1.2, 2.1, 3.0, 4.0];
const GLAZE = ["(.74,.72,.67)", "(.62,.76,.93)", "(.38,.58,.90)", "(.21,.42,.84)", "(.11,.26,.70)"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** One label per month, at the first week that starts in it; a stub month at the left edge is dropped. */
export function monthLabels(weeks) {
  const month = (w) => Number(w.contributionDays[0].date.slice(5, 7)) - 1;
  const labels = weeks.flatMap((w, i) => (i === 0 || month(w) !== month(weeks[i - 1]) ? [{ week: i, text: MONTHS[month(w)] }] : []));
  if (labels.length > 1 && labels[1].week - labels[0].week < 4) labels.shift();
  // Same for a month that has only just started at the right edge: it would hang off the tray.
  if (labels.length > 1 && weeks.length - labels.at(-1).week < 2) labels.pop();
  return labels;
}

/** The whole model as Sculta-Pipe text. Z is up; the camera looks along +Y at the tilted tray. */
function model(weeks) {
  const left = -(weeks.length - 1) / 2;
  const cells = LEVELS.map(() => []);
  weeks.forEach((w, i) => {
    for (const d of w.contributionDays) cells[LEVELS.indexOf(d.contributionLevel)].push([left + i, 3 - d.weekday]);
  });
  const width = weeks.length + 3.6;
  const parts = [
    ["tray", `box(${width},10.8,.6, at=(0,-1.1,-.55)) | bevel(vertical,.3,segs=3) | mat("tray", color=(.17,.19,.24), roughness=.8)`],
  ];
  cells.forEach((list, l) => {
    if (!list.length) return;
    const h = HEIGHTS[l];
    const at = list.map(([x, y]) => `(${x},${y},${(h / 2 - 0.25).toFixed(3)})`).join(",");
    parts.push([`tile${l}`, `[box(.86,.86,${h}, at=q) | bevel(vertical,.14,segs=3) for q in [${at}]] | mat("glaze${l}", color=${GLAZE[l]}, roughness=${l ? 0.18 : 0.6})`]);
  });
  monthLabels(weeks).forEach(({ week, text }, i) => {
    const size = 1.15;
    const x = left + week - 0.4 + (0.81 * size * text.length) / 2;
    parts.push([`month${i}`, `text3d("${text}", height=${size}, depth=.16) | rot(56,0,0) | move(${x.toFixed(2)},-5,.3) | mat("ink", color=(.80,.83,.90), roughness=.5)`]);
  });
  return parts.map(([name, expr]) => `${name} = ${expr} | rot(0,0,9) | rot(34,0,0)`).join("\n") + "\n";
}

/** 8-bit, non-interlaced RGB or RGBA only, which is what Sculta writes. */
function readPng(file) {
  const buf = readFileSync(file);
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const channels = { 2: 3, 6: 4 }[buf[25]];
  assert(buf[24] === 8 && channels && buf[28] === 0, "unexpected PNG format");
  const data = [];
  for (let at = 8; at < buf.length; at += 12 + buf.readUInt32BE(at)) {
    if (buf.toString("latin1", at + 4, at + 8) === "IDAT") data.push(buf.subarray(at + 8, at + 8 + buf.readUInt32BE(at)));
  }
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * channels;
  const px = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let i = 0; i < stride; i++) {
      const o = y * stride + i;
      const a = i >= channels ? px[o - channels] : 0;
      const b = y ? px[o - stride] : 0;
      const c = y && i >= channels ? px[o - stride - channels] : 0;
      const p = a + b - c;
      const paeth = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      px[o] = raw[y * (stride + 1) + 1 + i] + [0, a, b, (a + b) >> 1, paeth][filter];
    }
  }
  return { width, height, channels, px };
}

function writePng(file, width, height, rgb) {
  const chunk = (type, body) => {
    const out = Buffer.alloc(body.length + 12);
    out.writeUInt32BE(body.length, 0);
    out.write(type, 4, "latin1");
    body.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, body.length + 8)) >>> 0, body.length + 8);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) rgb.copy(raw, y * (width * 3 + 1) + 1, y * width * 3, (y + 1) * width * 3);
  writeFileSync(file, Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", head), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
}

/**
 * Marks the pale studio backdrop: a flood fill from the border, so the pale tiles inside the dark tray stay.
 * Grown by two pixels to swallow the anti-aliased fringe.
 */
export function backdrop({ width, height, channels, px }) {
  const mask = new Uint8Array(width * height);
  const stack = [];
  const visit = (i) => {
    const o = i * channels;
    if (!mask[i] && Math.min(px[o], px[o + 1], px[o + 2]) > 225) {
      mask[i] = 1;
      stack.push(i);
    }
  };
  for (let x = 0; x < width; x++) {
    visit(x);
    visit((height - 1) * width + x);
  }
  for (let y = 0; y < height; y++) {
    visit(y * width);
    visit(y * width + width - 1);
  }
  while (stack.length) {
    const i = stack.pop();
    const x = i % width;
    if (x > 0) visit(i - 1);
    if (x < width - 1) visit(i + 1);
    if (i >= width) visit(i - width);
    if (i < width * (height - 1)) visit(i + width);
  }
  for (let pass = 0; pass < 2; pass++) {
    const before = mask.slice();
    for (let i = 0; i < mask.length; i++) {
      if (before[i - 1] || before[i + 1] || before[i - width] || before[i + width]) mask[i] = 1;
    }
  }
  return mask;
}

/** Swaps the backdrop for dark and crops to the model. */
function finish(image, pad = 40) {
  const { width, height, channels, px } = image;
  const mask = backdrop(image);
  // The renderer draws a small axis mark in the top-left corner; it is not part of the model.
  for (let y = 0; y < height * 0.08; y++) mask.fill(1, y * width, y * width + Math.round(width * 0.08));
  let [x0, y0, x1, y1] = [width, height, 0, 0];
  for (let i = 0; i < mask.length; i++) {
    if (mask[i]) continue;
    const x = i % width;
    const y = (i / width) | 0;
    [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x), Math.max(y1, y)];
  }
  assert(x1 > x0 && y1 > y0, "render is empty");
  const [w, h] = [x1 - x0 + 1 + 2 * pad, y1 - y0 + 1 + 2 * pad];
  const out = Buffer.alloc(w * h * 3, Buffer.from(BACKGROUND));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = y * width + x;
      if (!mask[i]) px.copy(out, ((y - y0 + pad) * w + x - x0 + pad) * 3, i * channels, i * channels + 3);
    }
  }
  return { w, h, out };
}

async function fetchCalendar(login) {
  assert(process.env.GITHUB_TOKEN, "Set GITHUB_TOKEN (or pass --data)");
  const query = "query($login:String!){user(login:$login){contributionsCollection{contributionCalendar{weeks{contributionDays{date weekday contributionLevel}}}}}}";
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { authorization: `bearer ${process.env.GITHUB_TOKEN}`, "user-agent": "porcelain-contributions" },
    body: JSON.stringify({ query, variables: { login } }),
  });
  const json = await res.json();
  assert(res.ok && json.data?.user, `GitHub: ${json.errors?.[0]?.message ?? json.message ?? res.status}`);
  return json;
}

function check() {
  const week = (date) => ({ contributionDays: [{ date, weekday: 0, contributionLevel: "NONE" }] });
  const dates = ["2025-12-28", "2026-01-04", "2026-01-11", "2026-01-18", "2026-01-25", "2026-02-01", "2026-02-08", "2026-02-15", "2026-02-22", "2026-03-01"];
  assert.deepStrictEqual(monthLabels(dates.map(week)), [{ week: 1, text: "Jan" }, { week: 5, text: "Feb" }]);
  // A dark ring around one pale pixel, on a pale field: the field goes, the enclosed pixel stays.
  const size = 11;
  const px = Buffer.alloc(size * size * 3, 240);
  for (let y = 2; y <= 8; y++) for (let x = 2; x <= 8; x++) if (x !== 5 || y !== 5) px.fill(20, (y * size + x) * 3, (y * size + x) * 3 + 3);
  const mask = backdrop({ width: size, height: size, channels: 3, px });
  assert.equal(mask[0], 1);
  assert.equal(mask[5 * size + 5], 0);
  console.log("ok");
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { data: { type: "string" }, out: { type: "string", default: "contributions.png" }, check: { type: "boolean" } },
  });
  if (values.check) return check();
  const login = positionals[0] ?? process.env.GITHUB_REPOSITORY_OWNER;
  assert(values.data || login, "Pass a GitHub username");
  const json = values.data ? JSON.parse(readFileSync(values.data, "utf8")) : await fetchCalendar(login);
  const { weeks } = json.data.user.contributionsCollection.contributionCalendar;

  const dir = mkdtempSync(join(tmpdir(), "porcelain-"));
  try {
    writeFileSync(join(dir, "graph.sculta"), model(weeks));
    execFileSync("npx", ["-y", "sculta-3d@0.4.7", "render", "--scene", "--view", "front", "--size", "2048", "--out", join(dir, "raw.png"), join(dir, "graph.sculta")], { stdio: ["ignore", "ignore", "inherit"] });
    const { w, h, out } = finish(readPng(join(dir, "raw.png")));
    writePng(values.out, w, h, out);
    console.log(`${values.out} ${w}x${h}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

await main();
