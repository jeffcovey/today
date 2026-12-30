/**
 * The web view hands out a vault file that it doesn't render as it is, from the
 * address where the user is logged in. A web page or an SVG picture among them
 * may have come from anywhere: saved from the web, or sent by an MCP client. So
 * they open without their scripts, which could do whatever the user can. Styles
 * and pictures next to a saved page still load. Windows that they open are held to
 * the same, or a link could run a script in one.
 */

const SANDBOX = 'sandbox allow-same-origin allow-popups allow-modals allow-downloads';

/** The response headers for a vault file that is sent as it is. */
export function rawFileHeaders(filePath) {
  return {
    // Its type goes by its name; a browser may not guess at another.
    'X-Content-Type-Options': 'nosniff',
    // Browsers won't show a PDF in a sandbox, and run none of its scripts in the page.
    ...(/\.pdf$/i.test(filePath) ? {} : { 'Content-Security-Policy': SANDBOX }),
  };
}
