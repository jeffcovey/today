// domutils 3 has high-severity advisories that only 4.1 fixes, and cheerio
// 1.2.0 (the latest) still asks for 3. domutils 4 drops exports that 3 had:
// these node checks, without which every cheerio selector throws
// "adapter.isTag is not a function", and findOneChild, which none of our
// dependencies calls, so it is not restored here.
//
// Keep "version" in package.json equal to the installed domutils-upstream:
// npm audit judges this package by that number.
//
// Once cheerio releases a version that uses domutils 4, remove this package,
// the "domutils" dependency and cheerio's domutils override in package.json,
// the "COPY vendor/" line in the Dockerfile, test/vendor-domutils.test.js, and
// the vendor/ lines in README.md and docs/ARCHITECTURE.md. Keep the
// "htmlparser2@10.1.0" override until mailparser and its html-to-text use an
// htmlparser2 on domutils 4: without it they bring domutils 3 back.
export * from 'domutils-upstream';
export { hasChildren, isCDATA, isComment, isDocument, isTag, isText } from 'domhandler';
