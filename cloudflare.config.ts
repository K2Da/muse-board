import { bindings, defineConfig } from "cf/config";

// D1 migrations live in ./migrations (the `cf d1 migrations` default), so the
// old `migrations_dir` option has nothing to carry over (cf migrate TODO resolved).

export default defineConfig({
	worker: {
		name: "muse-board",
		compatibilityDate: "2026-11-01",
		entrypoint: "src/index.ts",
		env: {
			DB: bindings.d1({
				name: "muse-board",
				id: "6088d417-9e13-4074-a8ce-bccce0798c17",
			}),
			IMAGES: bindings.r2({
				name: "muse-board-images",
			}),
		},
	},
});
