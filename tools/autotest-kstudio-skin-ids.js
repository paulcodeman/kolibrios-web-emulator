const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const bridge = fs.readFileSync(path.join(__dirname, "../src/ui/kstudio-cmm.js"), "utf8");
const id = "dark_night.skn:" + "a".repeat(64);
const dark = {id, name: "dark_night", base64: "REFTSw=="};
const changed = {...dark, id: "dark_night.skn:" + "b".repeat(64), base64: "Q0hORw=="};
const light = {id: "a_light.skn:" + "c".repeat(64), name: "a_light", base64: "TElHVA=="};

function mount(catalog, legacy, selection) {
  let loaded, active;
  const KosEmu = {
    assets: {
      builtinKolibriRoot: {label: "builtin"},
      kstudioSkins: catalog,
      kstudioLegacySkinIndices: legacy,
    },
    ui: {bundledRoot: {createBundledRoot() {
      return {mutationProvider(operation, target, options) {
        assert.equal(operation, "create-file");
        assert.equal(target, "/sys/KSTUDIO.SKN");
        loaded = Buffer.from(options.data).toString();
        return {errorCode: 0};
      }};
    }}}
  };
  vm.runInNewContext(bridge, {KosEmu, document: {currentScript: {src: "http://localhost/src/ui/kstudio-cmm.js"}}, URL, atob});
  KosEmu.ui.mountKStudioRunRoot({
    sessionManager: {setSystemSkinPath(target) { active = target; return 0; }},
    updateFsRootStatus() {}
  }, selection);
  return {loaded, active};
}

const expected = {loaded: "DASK", active: "/sys/KSTUDIO.SKN"};
assert.deepEqual(mount([light, dark], false, id), expected);
assert.deepEqual(mount([dark, light], true, "0"), expected);
assert.throws(() => mount([light, dark], false, "0"), /Save your project and reload KStudio/);
assert.throws(() => mount([light, changed], false, id), /Save your project and reload KStudio/);
assert.deepEqual(mount([light, changed], false, ""), {loaded: undefined, active: undefined});
console.log("KStudio skin catalog handoff: 5 checks passed.");
