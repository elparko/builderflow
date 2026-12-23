namespace BuilderFlow.PcbDatum

/-- KiCad sheet origin offset from Sculta center datum in integer microns (100 mm). -/
def datumOriginUm : Int := 100000

/-- Convert Sculta coordinates (Y-up, center-origin) to KiCad coordinates (Y-down, offset +100 mm). -/
def scultaToKicad (x y : Int) : Int × Int :=
  (datumOriginUm + x, datumOriginUm - y)

/-- Convert KiCad coordinates (Y-down, offset +100 mm) back to Sculta coordinates (Y-up, center-origin). -/
def kicadToSculta (kx ky : Int) : Int × Int :=
  (kx - datumOriginUm, datumOriginUm - ky)

def scultaToKicadP (p : Int × Int) : Int × Int :=
  scultaToKicad p.1 p.2

def kicadToScultaP (p : Int × Int) : Int × Int :=
  kicadToSculta p.1 p.2

def intAbs (a : Int) : Int :=
  if a ≥ 0 then a else -a

def manhattanDist (p q : Int × Int) : Int :=
  intAbs (q.1 - p.1) + intAbs (q.2 - p.2)

def sqDist (p q : Int × Int) : Int :=
  (q.1 - p.1) * (q.1 - p.1) + (q.2 - p.2) * (q.2 - p.2)

/-! ## Round-Trip Bijection Theorems -/

theorem kicadToSculta_scultaToKicad (x y : Int) :
    kicadToSculta (scultaToKicad x y).1 (scultaToKicad x y).2 = (x, y) := by
  unfold kicadToSculta scultaToKicad datumOriginUm
  simp only [Prod.mk.injEq]
  constructor <;> omega

theorem scultaToKicad_kicadToSculta (kx ky : Int) :
    scultaToKicad (kicadToSculta kx ky).1 (kicadToSculta kx ky).2 = (kx, ky) := by
  unfold kicadToSculta scultaToKicad datumOriginUm
  simp only [Prod.mk.injEq]
  constructor <;> omega

theorem kicadToScultaP_scultaToKicadP (p : Int × Int) :
    kicadToScultaP (scultaToKicadP p) = p := by
  exact kicadToSculta_scultaToKicad p.1 p.2

theorem scultaToKicadP_kicadToScultaP (p : Int × Int) :
    scultaToKicadP (kicadToScultaP p) = p := by
  exact scultaToKicad_kicadToSculta p.1 p.2

theorem scultaToKicad_injective {x1 y1 x2 y2 : Int}
    (h : scultaToKicad x1 y1 = scultaToKicad x2 y2) :
    x1 = x2 ∧ y1 = y2 := by
  unfold scultaToKicad datumOriginUm at h
  simp only [Prod.mk.injEq] at h
  constructor <;> omega

theorem kicadToSculta_injective {kx1 ky1 kx2 ky2 : Int}
    (h : kicadToSculta kx1 ky1 = kicadToSculta kx2 ky2) :
    kx1 = kx2 ∧ ky1 = ky2 := by
  unfold kicadToSculta datumOriginUm at h
  simp only [Prod.mk.injEq] at h
  constructor <;> omega

/-! ## Metric Preservation Theorems -/

theorem intAbs_neg (a : Int) : intAbs (-a) = intAbs a := by
  unfold intAbs
  omega

theorem scultaToKicad_manhattan_preserved (x1 y1 x2 y2 : Int) :
    manhattanDist (scultaToKicad x1 y1) (scultaToKicad x2 y2) =
      manhattanDist (x1, y1) (x2, y2) := by
  unfold manhattanDist scultaToKicad datumOriginUm
  have hx : (100000 + x2) - (100000 + x1) = x2 - x1 := by omega
  have hy : (100000 - y2) - (100000 - y1) = -(y2 - y1) := by omega
  rw [hx, hy, intAbs_neg]

theorem kicadToSculta_manhattan_preserved (kx1 ky1 kx2 ky2 : Int) :
    manhattanDist (kicadToSculta kx1 ky1) (kicadToSculta kx2 ky2) =
      manhattanDist (kx1, ky1) (kx2, ky2) := by
  unfold manhattanDist kicadToSculta datumOriginUm
  have hx : (kx2 - 100000) - (kx1 - 100000) = kx2 - kx1 := by omega
  have hy : (100000 - ky2) - (100000 - ky1) = -(ky2 - ky1) := by omega
  rw [hx, hy, intAbs_neg]

theorem scultaToKicad_sqDist_preserved (x1 y1 x2 y2 : Int) :
    sqDist (scultaToKicad x1 y1) (scultaToKicad x2 y2) =
      sqDist (x1, y1) (x2, y2) := by
  unfold sqDist scultaToKicad datumOriginUm
  have hx : (100000 + x2) - (100000 + x1) = x2 - x1 := by omega
  have hy : (100000 - y2) - (100000 - y1) = -(y2 - y1) := by omega
  rw [hx, hy, Int.neg_mul_neg]

theorem kicadToSculta_sqDist_preserved (kx1 ky1 kx2 ky2 : Int) :
    sqDist (kicadToSculta kx1 ky1) (kicadToSculta kx2 ky2) =
      sqDist (kx1, ky1) (kx2, ky2) := by
  unfold sqDist kicadToSculta datumOriginUm
  have hx : (kx2 - 100000) - (kx1 - 100000) = kx2 - kx1 := by omega
  have hy : (100000 - ky2) - (100000 - ky1) = -(ky2 - ky1) := by omega
  rw [hx, hy, Int.neg_mul_neg]

/-! ## Concrete `rev-0003` M3 Mounting Hole Datum Checks -/

theorem rev0003_hole_fr_datum :
    kicadToScultaP (scultaToKicad 22000 14500) = (22000, 14500) := by decide

theorem rev0003_hole_fl_datum :
    kicadToScultaP (scultaToKicad (-22000) 14500) = (-22000, 14500) := by decide

theorem rev0003_hole_bl_datum :
    kicadToScultaP (scultaToKicad (-22000) (-14500)) = (-22000, -14500) := by decide

theorem rev0003_hole_br_datum :
    kicadToScultaP (scultaToKicad 22000 (-14500)) = (22000, -14500) := by decide

theorem rev0003_hole_pitch_x_preserved :
    sqDist (scultaToKicad (-22000) 14500) (scultaToKicad 22000 14500) =
      sqDist (-22000, 14500) (22000, 14500) := by decide

end BuilderFlow.PcbDatum
