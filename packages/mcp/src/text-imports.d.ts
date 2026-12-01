// Files esbuild bundles as text (penguin-guide.ts).
declare module "*.md" {
  const text: string;
  export default text;
}
declare module "*.txt" {
  const text: string;
  export default text;
}
