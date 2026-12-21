const headers = {
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Opener-Policy': 'same-origin',
};
export default { server: { headers }, preview: { headers }, build: { target: 'es2022' } };
