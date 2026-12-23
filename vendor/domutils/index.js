// domutils 3 has high-severity advisories that only 4.1 fixes, and cheerio
// 1.2.0 (the latest) still asks for 3. domutils 4 is a drop-in for it except
// that it no longer re-exports these checks from domhandler; without isTag,
// every cheerio selector throws "adapter.isTag is not a function".
//
// Remove this package, the "domutils" dependency, and the domutils overrides
// in package.json once cheerio releases a version that uses domutils 4.
export * from 'domutils-upstream';
export { hasChildren, isCDATA, isComment, isDocument, isTag, isText } from 'domhandler';
