/**
 * Starter multi-part assembly combining 3D-printable enclosure parts with
 * non-printable pre-bought PCBs and M3 brass heat-set inserts.
 *
 * Demonstrates BuilderFlow's core workflow:
 *  - Every named part is independently selectable, labeled, and explodable
 *  - Non-printable PCBs & hardware participate in collision/clearance checks
 *  - Only `role=printable` parts are exported & sliced for the Elegoo Centauri 2
 */
export const STARTER_ASSEMBLY_CODE = `units("mm")

# @part enclosure_base role=printable label="Lower Enclosure Shell" material="PLA Matte Charcoal" color="#d97706" explode=(0, 0, -24) notes="Main 3D-printed housing with USB-C slot and PCB standoffs"
# @part esp32_pcb      role=pcb       label="ESP32-S3 DevKitC PCB"  material="FR-4 Green PCB"    color="#16a34a" explode=(0, 0, 4)   notes="Pre-bought 55x28mm dev board (do not print)"
# @part oled_module    role=pcb       label="0.96in I2C OLED"     material="Blue PCB + Glass"  color="#2563eb" explode=(0, 0, 28)   notes="Pre-bought SSD1306 display breakout (do not print)"
# @part m3_inserts     role=hardware  label="4x M3 Heat-Set Inserts" material="Knurled Brass"    color="#eab308" explode=(38, -28, 6) notes="Voron-spec M3x5.7 brass inserts (McMaster / AliExpress)"
# @part enclosure_lid  role=printable label="Top Bezel Lid"         material="PLA Matte Charcoal" color="#ea580c" explode=(0, 0, 52)  notes="3D-printed lid with recessed OLED window and M3 countersinks"

# 1) 3D-Printable Lower Enclosure (74 x 46 x 18 mm, 2.8 mm walls, USB-C slot, 4x M3 corner bosses)
_outer_base = box(74, 46, 18, z0=0) | bevel("vertical", 2.0, segs=3)
_cavity = box(68.4, 40.4, 16, z0=2.6)
_usbc_slot = box(10, 12, 6.5, at=(-36, 0, 9.2))
_standoff = cyl(2.6, 4.0, z0=2.4)
_boss = cyl(3.8, 15.2, z0=2.4)
_insert_bore = cyl(2.1, 8.0, z0=10.5)
enclosure_base = _outer_base
  | cut(_cavity)
  | cut(_usbc_slot)
  | add(_boss, at=[(-32, -18, 0), (32, -18, 0), (-32, 18, 0), (32, 18, 0)])
  | cut(_insert_bore, at=[(-32, -18, 0), (32, -18, 0), (-32, 18, 0), (32, 18, 0)])
  | add(_standoff, at=[(-23, -11, 0), (23, -11, 0), (-23, 11, 0), (23, 11, 0)])
  | mat("pla_charcoal", color=(0.24, 0.26, 0.30), roughness=0.58)

# 2) Non-Printable Pre-Bought ESP32-S3 DevKitC PCB (55 x 28 mm, resting cleanly at Z=6.6 mm)
esp32_pcb = box(55, 28, 1.6, z0=6.6)
  | add(box(17, 15.5, 3.0, z0=8.2), at=(14, 0, 0))
  | add(box(9, 7.5, 3.2, z0=8.2), at=(-24, 0, 0))
  | mat("fr4_green", color=(0.11, 0.48, 0.27), roughness=0.42)

# 3) Non-Printable Pre-Bought 0.96" OLED Breakout Module (27.3 x 27.8 mm)
oled_module = box(27.3, 27.8, 1.6, z0=13.4)
  | add(box(24.5, 14.0, 1.6, z0=15.0), at=(0, 0, 0))
  | mat("oled_blue", color=(0.14, 0.34, 0.72), roughness=0.32)

# 4) Non-Printable COTS Hardware: 4x M3 Brass Heat-Set Inserts seated in the corner bosses
_one_insert = pipe(2.0, 1.25, 5.5, z0=12.0)
m3_inserts = _one_insert | move(-32, -18, 0)
  | add(_one_insert, at=[(32, -18, 0), (-32, 18, 0), (32, 18, 0)])
  | mat("knurled_brass", color=(0.82, 0.63, 0.22), metallic=0.88, roughness=0.30)

# 5) 3D-Printable Top Bezel Lid (74 x 46 x 4.2 mm with OLED viewport + M3 clearance holes)
enclosure_lid = box(74, 46, 4.2, z0=18.2)
  | bevel("vertical", 2.0, segs=3)
  | cut(box(25.2, 14.8, 6.0, z0=17.4))
  | cut(cyl(1.7, 6.0, z0=17.4), at=[(-32, -18, 0), (32, -18, 0), (-32, 18, 0), (32, 18, 0)])
  | mat("pla_amber", color=(0.82, 0.45, 0.12), roughness=0.52)
`;
