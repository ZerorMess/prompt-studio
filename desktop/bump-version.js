// Usage: npm run bump -- 1.2.0
// Updates the version in package.json, package-lock.json, src-tauri/tauri.conf.json,
// src-tauri/Cargo.toml and the prompt-studio entry in src-tauri/Cargo.lock.
const fs = require("fs");
const path = require("path");
const v = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(v || "")) {
  console.error("Usage: npm run bump -- 1.2.0");
  process.exit(1);
}
const rd = (p) => fs.readFileSync(path.join(__dirname, p), "utf8");
const wr = (p, t) => fs.writeFileSync(path.join(__dirname, p), t);
const bumpJson = (p, fn) => {
  const j = JSON.parse(rd(p));
  fn(j);
  wr(p, JSON.stringify(j, null, 2) + "\n");
};
bumpJson("package.json", (j) => (j.version = v));
if (fs.existsSync(path.join(__dirname, "package-lock.json"))) {
  bumpJson("package-lock.json", (j) => {
    j.version = v;
    if (j.packages && j.packages[""]) j.packages[""].version = v;
  });
}
bumpJson("src-tauri/tauri.conf.json", (j) => (j.version = v));
wr("src-tauri/Cargo.toml", rd("src-tauri/Cargo.toml").replace(/^version = ".*"$/m, `version = "${v}"`));
const lockPath = "src-tauri/Cargo.lock";
if (fs.existsSync(path.join(__dirname, lockPath))) {
  wr(lockPath, rd(lockPath).replace(/(name = "prompt-studio"\r?\nversion = )"[^"]*"/, `$1"${v}"`));
}
console.log("Version set to", v, "— next: git commit, git tag v" + v + ", git push --tags");
