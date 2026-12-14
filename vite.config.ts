import { reactRouter } from "@react-router/dev/vite";
import { defineConfig } from "vite";
import path from "path";
import tailwindcss from "@tailwindcss/vite";

const START = Date.now();
const elapsed = () => `${((Date.now() - START) / 1000).toFixed(2)}s`;

const timingPlugin = {
	name: "startup-timer",
	configResolved() {
		console.log(`[timer] vite config resolved: ${elapsed()}`);
	},
	buildStart() {
		console.log(`[timer] build start (dep scan begins): ${elapsed()}`);
	},
	configureServer(server: any) {
		server.httpServer?.once("listening", () => {
			console.log(`[timer] server LISTENING: ${elapsed()}`);
		});
	},
};

export default defineConfig({
	ssr: {
		noExternal: ["primereact", "primeicons"],
	},
	plugins: [
		timingPlugin,
		reactRouter(),
		tailwindcss(),
		{
			name: "custom-security-headers",
			configureServer(server) {
				const port = server.config.server.port;
				process.env.VITE_SERVER_PORT = String(port);
				server.middlewares.use((req, res, next) => {
					req.url;
					res.setHeader("Referrer-Policy", "no-referrer-when-downgrade");
					res.setHeader(
						"Permissions-Policy",
						"geolocation=(self), microphone=(), camera=(), fullscreen=(self), payment=()",
					);
					res.setHeader("X-Frame-Options", "SAMEORIGIN");
					res.setHeader("X-Powered-By", "");
					res.setHeader("X-XSS-Protection", "1; mode=block");
					res.setHeader("X-Content-Type-Options", "nosniff");
					res.setHeader(
						"Cache-Control",
						"no-store, no-cache, must-revalidate, proxy-revalidate",
					);
					res.setHeader(
						"Content-Security-Policy",
						// leaflet-draw's own CSS loads a toolbar icon spritesheet from this same
						// cdnjs host -- img-src was missing it, blocking the icons.
						"default-src 'self'; script-src 'self' 'unsafe-inline' blob: https://unpkg.com https://cdnjs.cloudflare.com https://*.preventionweb.net https://ajax.cloudflare.com https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline' https://unpkg.com https://cdnjs.cloudflare.com https://*.preventionweb.net; img-src 'self' data: blob: https://*.preventionweb.net https://*.basemaps.cartocdn.com https://tile.openstreetmap.org https://*.tile.openstreetmap.org https://maps.google.com https://rawgit.com https://cdnjs.cloudflare.com; font-src 'self' https:; connect-src 'self' https: wss: ws: https://data.undrr.org https://nominatim.openstreetmap.org https://unb2c.b2clogin.com https://*.b2clogin.com; worker-src 'self' blob:; frame-src 'self' https://unb2c.b2clogin.com https://*.b2clogin.com; form-action 'self' https://*.b2clogin.com; object-src 'self' data: blob:; base-uri 'self'; frame-ancestors 'self';",
					);
					next();
				});
			},
		},
	],
	resolve: {
		alias: {
			"~": path.resolve(__dirname, "app"), // Define "~" as an alias for the "app" directory
			"~node_modules": path.resolve(__dirname, "node_modules"), // Points to "node_modules"
		},
		dedupe: ["react", "react-dom", "react-router"],
	},
	publicDir: path.resolve(__dirname, "public"), // Ensures the "public" folder is correctly configured
	optimizeDeps: {
		include: [
			"react",
			"react-dom",
			"react-router",
			"drizzle-orm",
			"drizzle-orm/node-postgres",
			"drizzle-orm/pg-core",
			"i18next",
			"react-i18next",
			"i18next-fs-backend",
			"remix-i18next",
			"@nestjs/core",
			"@nestjs/common",
			"@nestjs/swagger",
			"nestjs-zod",
			"zod",
			"bcryptjs",
			"otpauth",
			"pino",
			"reflect-metadata",
			// Pre-bundle browser-side UI, icon, chart, date, and geospatial deps at startup
			// to prevent mid-session re-optimization reloads that can split React instances
			// ("Cannot read properties of null (reading 'useContext')").
			"primereact/accordion",
			"primereact/api",
			"primereact/avatar",
			"primereact/breadcrumb",
			"primereact/button",
			"primereact/calendar",
			"primereact/card",
			"primereact/checkbox",
			"primereact/column",
			"primereact/confirmdialog",
			"primereact/datatable",
			"primereact/dataview",
			"primereact/dialog",
			"primereact/divider",
			"primereact/dropdown",
			"primereact/fileupload",
			"primereact/inputmask",
			"primereact/inputtext",
			"primereact/inputtextarea",
			"primereact/listbox",
			"primereact/menu",
			"primereact/menubar",
			"primereact/message",
			"primereact/multiselect",
			"primereact/paginator",
			"primereact/password",
			"primereact/progressspinner",
			"primereact/radiobutton",
			"primereact/selectbutton",
			"primereact/stepper",
			"primereact/stepperpanel",
			"primereact/tabview",
			"primereact/tag",
			"primereact/toast",
			"primereact/tooltip",
			"primereact/tree",
			"primereact/treeselect",
			"primereact/virtualscroller",
			"react-transition-group",
			"lucide-react",
			"react-aria-components",
			"react-icons/ai",
			"react-icons/fa",
			"react-json-view-lite",
			"recharts",
			"date-fns",
			"@turf/helpers",
			"@turf/combine",
			"@turf/boolean-clockwise",
			"@turf/boolean-point-in-polygon",
			"@turf/boolean-within",
		],
		// nestjs-i18n's optional-peer require()s (graphql/hbs) break the scanner even though
		// it's server-only — see vite.config.ts git history for details.
		exclude: ["nestjs-i18n"],
	},
	server: {
		allowedHosts: [".ddev.site", ".undrr.org", ".deltaresilience.org"],
	},
});
