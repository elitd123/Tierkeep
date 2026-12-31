declare module "*.sql" {
  const sql: string;
  export default sql;
}

/**
 * claim `*.html` is an HTMLBundle (for its bundler entrypoints), which is not
 * what a text import yields — the more specific pattern wins.
 */
declare module "*.template.html" {
  const html: string;
  export default html;
}
