// Lets TypeScript import the stylesheet as text (Vite's ?inline suffix).
declare module '*.css?inline' {
  const css: string;
  export default css;
}
