// Location of the LaTeX service sources: ./latex in the published plugin repository,
// ../latex in the roo7 monorepo.
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const candidates = [path.join(root, "latex"), path.join(root, "..", "latex")];
const dir = candidates.find(candidate => fs.existsSync(path.join(candidate, "build-standalone.mjs")));
if (!dir) throw new Error(`LaTeX service sources not found in ${candidates.join(" or ")}`);
module.exports = dir;

if (require.main === module) {
    // `node scripts/latex-dir.cjs build`: regenerate the self-contained compose file.
    if (process.argv[2] === "build") {
        require("child_process").execFileSync(process.execPath, [path.join(dir, "build-standalone.mjs")], {stdio: "inherit"});
    } else {
        console.log(dir);
    }
}
