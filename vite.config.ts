import { cloudflare } from '@cloudflare/vite-plugin';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [cloudflare()],
  // Keep the historical dev URL (docs and skill.md say :8787).
  server: { port: 8787 },
});
