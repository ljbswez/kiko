import { loadEnv } from 'vite';

export default ({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  const apiUrl = (process.env.VITE_KIKO_API_URL || env.VITE_KIKO_API_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');
  return {
    plugins: [{
      name: 'kiko-local-discovery',
      configureServer(server) {
        server.middlewares.use('/__kiko', (_request, response) => {
          response.setHeader('Content-Type', 'application/json');
          response.setHeader('Cache-Control', 'no-store');
          response.end(JSON.stringify({ app: 'kiko', uiVersion: 2, apiUrl }));
        });
      },
    }],
    server: {
      host: '127.0.0.1',
      proxy: Object.fromEntries(['/health', '/models', '/transcribe'].map((route) => [route, { target: apiUrl }])),
      watch: { ignored: ['**/.cache/**', '**/samples/**/audio/**', '**/samples/**/sources/**', '**/samples/**/runs/**'] },
    },
  };
};
