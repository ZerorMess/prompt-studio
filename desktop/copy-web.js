const fs = require("fs");
const path = require("path");
const srcDir = path.resolve(__dirname, "..");
const destDir = path.resolve(__dirname, "web");
fs.mkdirSync(destDir, { recursive: true });
for (const name of ["index.html", "app.js", "i18n.js", "styles.css"]) {
  const src = path.join(srcDir, name);
  const dest = path.join(destDir, name);
  fs.copyFileSync(src, dest);
  console.log("copied", name);
}
