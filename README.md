# BuilderFlow

**Agent-forward, 100% offline / LAN-only 3D hardware assembly, slicing, print management, and oversight workbench for the Elegoo Centauri 2.**

BuilderFlow composes proven open-source building blocks into a single local workspace driven by **t3code** or **Antigravity** over **MCP**:

- **Pure-Rust 3D Modeling — [Sculta](https://github.com/wrong-nebula/sculta) (formerly *Forma*)** via bundled ~0.8 MB WASM (`sculta-3d`) — watertight manifold CSG, `Sculta-Pipe` language, pairwise hardware collision & wall-thickness lint, 4-view studio PNGs, and `.glb` / `.step` / `.3mf` / `.stl` export in ~15 ms with zero GPU.
- **Mixed-BOM Explodable Assemblies** — Build 3D-printable enclosures *together* with non-printable pre-bought **PCBs**, **OLEDs**, **fans**, **bearings**, **M3 brass inserts**, and imported **SolidCraft / KiCad** `.glb`/`.stl`/`.step` parts. Parts are **exploded & labeled by default**, individually selectable and editable, collision-checked against each other, and automatically filtered so only `role=printable` parts go to the slicer.
- **Backplane-Inspired Oversight UI** — Interactive Three.js viewport on a 256×256×256 mm Elegoo Centauri 2 build plate with live explode slider, floating part callouts, Z-section cutaway plane, click-to-pin 3D coordinate feedback (`Send to Agent`), git-backed revision history, and an explicit bed-clear print approval gate.
- **Build Management Alerts** — Automatic alerts for PCB/hardware collisions, thin FDM walls, stale slices, printer faults (filament runout, thermal warnings, spaghetti detection), low CANVAS spools, LAN disconnects, and print completion — with one-click **Escalate to Agent** and optional local LAN webhooks (`ntfy`, Home Assistant, Gotify).
- **100% LAN-Only / Private Tunnel Elegoo Centauri 2 Control** — Native CC2 inverted-MQTT client (port `1883`), UDP `52700` LAN discovery, ElegooLink v1.3.6 chunked `PUT /upload` (stock port `80` & OpenCentauri port `8080`), local MJPEG chamber camera snapshot proxy, plus a **Virtual Centauri 2 Simulator** so you can test the entire loop before your printer arrives.

---

## Quick Start

```bash
npm install
npm run build
npm start
```

Open **http://127.0.0.1:4848** — BuilderFlow automatically initializes a multi-part starter assembly (3D-printable ESP32-S3 enclosure + non-printable ESP32-S3 PCB, 0.96" OLED module, and 4x M3 brass heat-set inserts) in Virtual Centauri 2 mode.

To expose BuilderFlow across your private LAN or WireGuard/Tailscale server tunnel:

```bash
node packages/daemon/dist/cli.js up --host 0.0.0.0 --port 4848 --workspace /path/to/your/hardware-project
```

---

## Connecting t3code or Antigravity via MCP

BuilderFlow exposes **17 MCP tools** over both **Streamable HTTP** (`http://127.0.0.1:4848/mcp`, recommended so every agent edit renders live in the Oversight UI) and **stdio** (`builderflow mcp`).

### Streamable HTTP (Recommended for t3code & Antigravity)

```json
{
  "mcpServers": {
    "builderflow": {
      "url": "http://127.0.0.1:4848/mcp"
    }
  }
}
```

### Stdio Fallback

```json
{
  "mcpServers": {
    "builderflow": {
      "command": "node",
      "args": [
        "/absolute/path/to/builderflow/packages/daemon/dist/mcp-stdio.js",
        "--workspace",
        "/absolute/path/to/your/project"
      ]
    }
  }
}
```

See [docs/mcp-configs.md](docs/mcp-configs.md) for full tool reference and prompt workflows.

---

## Multi-Part Assembly Directives (`# @part`)

In any `.sculta` script, every top-level named variable (not starting with `_`) becomes an independently selectable, labeled, explodable 3D node. Annotate roles, labels, materials, and explode vectors right in source comments:

```sculta
units("mm")

# @part enclosure_base role=printable label="Lower Enclosure"   material="PLA Charcoal" explode=(0, 0, -24)
# @part esp32_pcb      role=pcb       label="ESP32-S3 DevKitC"  material="FR-4 PCB"     explode=(0, 0, 4)
# @part m3_inserts     role=hardware  label="4x M3 Inserts"     material="Brass"        explode=(0, -34, 10)
# @part enclosure_lid  role=printable label="Top Bezel Lid"     material="PLA Amber"    explode=(0, 0, 52)
```

- `role=printable`: Exported per-part to `.3mf` & `.stl`, included in Elegoo Centauri 2 slicing.
- `role=pcb` / `role=hardware` / `role=reference`: Included in 3D visualization, explode view, BOM, and `HARDWARE_COLLISION` clearance lint — **automatically excluded from slicing**.

---

## Elegoo Centauri 2 (Zero Outside Internet / LAN-Only & Tunnel Setup)

1. On the printer touchscreen: **Settings → Network → LAN Only Mode → Enable**.
2. Assign the printer a static DHCP reservation on your router / private VLAN (no WAN egress needed).
3. In BuilderFlow's **Printer** tab:
   - Switch adapter to **Real Elegoo Centauri 2 (LAN-Only MQTT 1883)**.
   - Enter the printer's LAN or tunnel IP and access code (factory default: `123456`).
   - On the same subnet, click **Scan Local Subnet (UDP 52700)** to auto-fill the serial number; across a routed WireGuard/Tailscale tunnel, enter the serial number manually so no broadcast is required.
4. For real physical G-code slicing, install **ElegooSlicer** or **OrcaSlicer** on the host running `builderflow` (or set `BUILDERFLOW_SLICER_BIN=/path/to/orca-slicer`). BuilderFlow automatically injects `exclude_object=1` for Centauri 2 profiles and falls back to an offline dry-run estimator when no slicer binary is installed.

---

## Architecture

```
packages/
├── core/      # Sculta WASM engine, SolidCraft/STEP import, offline PCB/HW catalog,
│              # OrcaSlicer/ElegooSlicer CLI adapter, LAN CC2 MQTT + Mock simulator,
│              # Git-backed ProjectStore & Build Management Alert engine
├── daemon/    # Local HTTP + WebSocket hub, Streamable HTTP & stdio MCP server, CLI
└── web/       # Backplane-inspired Three.js Oversight Studio UI (explodable, labeled,
               # 3D pin annotations, alerts center, slicer gate, live LAN camera)
```

## Scripts

```bash
npm run build        # Build core, daemon, and web bundles
npm test             # Run end-to-end core + Sculta + slicer + mock CC2 tests
npm start            # Launch BuilderFlow daemon + Oversight UI on :4848
npm run mcp          # Launch stdio MCP server
```