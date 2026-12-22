# BuilderFlow MCP Tool Reference & Client Setup

BuilderFlow is designed to be controlled end-to-end by **t3code**, **Antigravity**, **Claude Code**, or **Codex** via MCP while the human supervises, explodes assemblies, pins 3D edit notes, reviews alerts, and approves prints in the Oversight UI.

## MCP Tools (17 Tools)

| Category | Tool | Purpose |
| --- | --- | --- |
| **Status** | `project_status` | Compact snapshot: active revision, all labeled parts (printable vs PCB/HW), open 3D review pins, unacknowledged alerts, latest slice, and live printer telemetry. |
| **Design** | `sculta_spec` | Compact Sculta-Pipe language reference + `# @part` multi-part directive syntax. |
| **Design** | `design_eval` | Evaluate a Sculta-Pipe assembly (mm, strict manifold), check build volume & PCB/HW collisions, export `.glb`/`.step`/per-part `.3mf`/`.stl` + 4-view PNG, checkpoint revision, and live-update the UI. |
| **Design** | `design_import` | Import external `.glb`, `.stl`, `.obj`, `.step`, or SolidCraft `.sc` parts with a role (`pcb`, `hardware`, `printable`, `reference`). |
| **Design** | `design_inspect` | Detailed per-part invariants, pairwise contacts, source code, preview paths, or revision-to-revision delta diffs. |
| **BOM / COTS** | `assembly_list_catalog` | List built-in offline non-printable PCBs and COTS hardware (ESP32-S3, RPi Zero 2 W, OLED, 4010 fan, 608 bearing, M3 inserts/screws, 18650 cell). |
| **BOM / COTS** | `assembly_add_hardware` | Insert a pre-bought PCB or hardware component from the catalog at `[x, y, z]` mm and re-check clearances. |
| **BOM / COTS** | `assembly_update_part` | Update a single part's label, role, material, notes, or explode vector. |
| **Oversight** | `review_list` | Read human 3D-pinned annotations (including target `partId`, exact `[x, y, z]` mm coordinates, and severity). |
| **Oversight** | `review_resolve` | Mark a review pin resolved after addressing it in a new revision. |
| **Alerts** | `alerts_list` | Read active build management alerts (collisions, thin walls, stale slices, filament runout, thermal warnings, print completion). |
| **Alerts** | `alerts_ack` | Acknowledge one or all alerts once addressed. |
| **Slicing** | `slice_part` | Slice all printable parts (or specific `partIds`) via headless ElegooSlicer / OrcaSlicer CLI; refuses non-printable parts. |
| **Printer** | `printer_status` | Live Elegoo Centauri 2 LAN MQTT (or Virtual Simulator) telemetry. |
| **Printer** | `printer_discover` | LAN-only UDP port `52700` printer scan. |
| **Printer** | `printer_camera_snapshot` | Capture a chamber camera snapshot for visual QA of print quality. |
| **Printer** | `printer_upload_and_print` | Upload sliced G-code over LAN (`PUT /upload`) and start print (MQTT `1020`). Enforces human approval & bed-clear safety gate. |
| **Printer** | `printer_control` | `pause`, `resume`, `stop`, `light_on`, `light_off`, `speed`, and `mock_fault` (in simulator mode). |

## Typical Agent Loop (t3code / Antigravity)

1. Call `project_status` and `review_list` to inspect the current assembly, open 3D user annotations, and any active build alerts.
2. Call `sculta_spec` once if you need a quick syntax refresher, then iterate on individual parts with `design_eval`.
3. Verify `lintIssues` has zero `HARDWARE_COLLISION` or `BUILD_VOLUME_EXCEEDED` errors and mark addressed pins with `review_resolve`.
4. Call `slice_part` (either all printable parts or one specific `partId`) and inform the human to confirm the build plate is clear and approve in the UI.
5. Once approved, call `printer_upload_and_print`, monitor progress with `printer_status` + `printer_camera_snapshot`, and react immediately to any `alerts_list` faults.

## Offline / Personal Server Tunnel Deployment

- Bind the daemon to your WireGuard or Tailscale interface (`--host 0.0.0.0 --port 4848` or `--host <tailscale-ip>`).
- Point t3code / Antigravity MCP to `http://<your-tunnel-host>:4848/mcp`.
- Keep the Elegoo Centauri 2 in **LAN-Only Mode** with zero internet access; the BuilderFlow daemon sits on the printer's LAN and proxies MQTT (`1883`), HTTP uploads (`80`/`8080`), and the single-upstream MJPEG camera (`8080`) over your private tunnel.
