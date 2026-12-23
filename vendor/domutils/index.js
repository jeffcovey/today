// domutils 3 has high-severity advisories that only 4.1 fixes, and cheerio
// 1.2.0 (the latest) still asks for 3. domutils 4 drops exports that 3 had:
// these node checks, without which every cheerio selector throws
// "adapter.isTag is not a function", and findOneChild, which none of our
// dependencies calls, so it is not restored here.
//
// To update domutils, raise "domutils-upstream" in the root package.json and
// "version" in this package's, since npm audit judges it by that version. The
// root entry also keeps domutils-upstream in the root node_modules, the only
// one the Docker services mount.
//
// Once cheerio releases a version that uses domutils 4, remove this package,
// the "domutils" and "domutils-upstream" dependencies and cheerio's domutils
// override in package.json, the "COPY vendor/" line in the Dockerfile, and the
// vendor/ lines in README.md and docs/ARCHITECTURE.md. Keep the
// "htmlparser2@10.1.0" override, and the mailparser case in
// test/vendor-domutils.test.js, until mailparser and its html-to-text use an
// htmlparser2 on domutils 4: without the override they bring domutils 3 back.
export * from 'domutils-upstream';
export { hasChildren, isCDATA, isComment, isDocument, isTag, isText } from 'domhandler';
