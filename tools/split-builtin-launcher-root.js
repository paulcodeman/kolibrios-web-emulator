"use strict";

const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(process.argv[2] || ".");
const original = "assets_kolibrios/builtin-root-data.js";
const indexPrefix = "assets_kolibrios/launcher-root";
const bundlePath = path.join(root, original);
const launchPage = path.join(root, "launcher.html");
const manifest = (require(bundlePath), globalThis.KosEmu.assets.builtinKolibriRoot);
const optional = new Map([
  ["3d", "3d"], ["demos", "demos"], ["games", "games"], ["develop", "develop"],
  ["media", "media"], ["network", "network"], ["file managers", "file-managers"]
]);
const autorun = manifest.files.find(file => file.path.toUpperCase() === "/SETTINGS/AUTORUN.DAT");
const bootPaths = new Set(
  Buffer.from(autorun?.base64 || "", "base64").toString("utf8").split(/\r?\n/)
    .map(line => /^\s*\/sys(\/\S+)/i.exec(line)?.[1]?.toLowerCase()).filter(Boolean)
);
// KIV is started by the desktop outside AUTORUN.DAT.
bootPaths.add("/media/kiv");
bootPaths.add("/media/palitra");
const groups = {};
const payloads = new Map();
const files = manifest.files.map(record => {
  const match = /^\/([^/]+)\//.exec(record.path.toLowerCase());
  const group = match ? optional.get(match[1]) : record.path.toLowerCase() === "/docpack" ? "documentation" : null;
  // Library/DLL/driver entry points and launcher system UI still use
  // synchronous host file readers. Leave them in the boot bundle.
  if (!group || !record.size || bootPaths.has(record.path.toLowerCase()) || /\.(obj|dll|sys)$/i.test(record.path)) {
    return record;
  }
  if (!payloads.has(group)) payloads.set(group, []);
  payloads.get(group).push([record.path, record.base64]);
  const {base64, ...meta} = record;
  return {...meta, deferred: {group, path: record.path}};
});

const stamp = content => createHash("sha256").update(content).digest("hex").slice(0, 16);
for (const [group, entries] of payloads) {
  const payload = JSON.stringify(entries);
  const target = `${indexPrefix}-${group}-${stamp(payload)}.json`;
  fs.writeFileSync(path.join(root, target), payload);
  groups[group] = target;
}
const index = JSON.stringify({...manifest, files, deferredGroups: groups, deferredFallback: original});
const indexScript = `globalThis.KosEmu.assets = globalThis.KosEmu.assets || {};\nglobalThis.KosEmu.assets.builtinKolibriRoot = ${index};\n`;
const indexName = `${indexPrefix}-${stamp(indexScript)}.js`;
fs.writeFileSync(path.join(root, indexName), indexScript);

const html = fs.readFileSync(launchPage, "utf8");
const script = `src="${original}"`;
assert.equal(html.split(script).length, 2, "launcher must reference the full bundle exactly once");
fs.writeFileSync(launchPage, html.replace(script, `src="${indexName}"`));
console.log(`Launcher boot bundle: ${Buffer.byteLength(indexScript)} bytes (was ${fs.statSync(bundlePath).size}), ${payloads.size} deferred groups`);
