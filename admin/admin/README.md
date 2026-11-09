# Mallchain Control Center (TSX)

Drop these files into your React + TypeScript app, for example `src/admin/`.

| File | What it is |
| --- | --- |
| `AdminApp.tsx` | The admin endpoint. Mount it on `/admin`. |
| `console.ts` | The console engine, unchanged from the working page. Marked `ts-nocheck` on purpose. |
| `admin-env.d.ts` | One-line type declaration so `admin.css?inline` imports compile. |
| `admin.css` | The console's stylesheet, unchanged. Imports the Bricolage Grotesque and IBM Plex Mono fonts. |
| `PlatformGate.tsx` | Wrap your user-facing app with it. Shows the admin's broadcast banner and the maintenance screen while the system lock is on. |

## Requirements

Vite (the stylesheet is imported with `?inline`) and React 18 or later. Your `index.html` needs `<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">` so the console keeps clear of phone notches, as it does in the preview.

## Use it

```tsx
import AdminApp from './admin/AdminApp';
<Route path="/admin" element={<AdminApp />} />

import PlatformGate from './admin/PlatformGate';
<PlatformGate apiUrl="https://api.mallchain.network"><App /></PlatformGate>
```

## Wire it to your node and backend

Set these in `.env`, or leave them empty and enter the URLs on the console's "Node and backend connection" page.

```
VITE_NODE_RPC_URL=https://rpc.mallchain.network
VITE_NODE_REST_URL=https://rest.mallchain.network
VITE_ADMIN_API_URL=https://api.mallchain.network
```

Without `VITE_ADMIN_API_URL` the console runs in demo mode with sample data and a built-in authenticator key.
With it, sign-in, 2FA, every table, approvals, evidence and the lock go through your backend.
The full endpoint contract is shown on the console's connection page. Your node and backend must allow this origin (CORS).

## Roles and what each admin sees

After sign-in every admin lands on My workspace. A Super Admin sees the whole platform. Every other role sees only its own area, for example a Validator Admin sees only validator activity, and a Supermarket Admin sees only supermarkets. Pages outside a role are hidden and refused, and the approvals queue and audit log show only what is relevant to that role.

Passwords are hashed and checked on your server. Locking after repeated failures and forcing a change after a reset also belong on the server. The demo hashes in the browser only so the flow can be tried.

Your server must enforce roles, approval tiers, 2FA and the system lock. The console only displays them.
