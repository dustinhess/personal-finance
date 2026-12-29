// Vite inlines imported images into the single-file app as data: URIs.
declare module '*.svg' {
  const url: string;
  export default url;
}
