namespace BuilderFlow.AssemblySpec

/-- Build volume limit per axis for Elegoo Centauri 2 in exact integer microns (256 mm). -/
def maxBuildAxisUm : Int := 256000

/-- Minimum allowed structural wall thickness in exact integer microns (1.2 mm). -/
def minAllowedWallUm : Int := 1200

/-- Minimum allowed functional clearance in exact integer microns (0.5 mm). -/
def minAllowedClearanceUm : Int := 500

/-- Minimum allowed mating/standoff hardware clearance in exact integer microns (0.2 mm). -/
def minAllowedHardwareClearanceUm : Int := 200

def absDiff (a b : Int) : Int :=
  if a ≥ b then a - b else b - a

structure Vec2Um where
  x : Int
  y : Int
  deriving Repr, DecidableEq

structure EnvelopeUm where
  x : Int
  y : Int
  z : Int
  deriving Repr, DecidableEq

structure HolePairUm where
  label : String
  primary : Vec2Um
  mating : Vec2Um
  toleranceUm : Int
  deriving Repr, DecidableEq

structure AssemblySpec where
  name : String
  envelope : EnvelopeUm
  minWallUm : Int
  pcbToBossClearanceUm : Int
  standoffClearanceUm : Int
  esp32ToOledClearanceUm : Int
  mountingHoles : List HolePairUm
  deriving Repr, DecidableEq

def checkEnvelope (e : EnvelopeUm) : Bool :=
  decide (0 < e.x ∧ e.x ≤ maxBuildAxisUm ∧
          0 < e.y ∧ e.y ≤ maxBuildAxisUm ∧
          0 < e.z ∧ e.z ≤ maxBuildAxisUm)

def checkWallThickness (wallUm : Int) : Bool :=
  decide (wallUm ≥ minAllowedWallUm)

def checkClearance (clearanceUm : Int) : Bool :=
  decide (clearanceUm ≥ minAllowedClearanceUm)

def checkHardwareClearance (clearanceUm : Int) : Bool :=
  decide (clearanceUm ≥ minAllowedHardwareClearanceUm)

def checkCoaxiality (h : HolePairUm) : Bool :=
  decide (0 ≤ h.toleranceUm ∧
          absDiff h.primary.x h.mating.x ≤ h.toleranceUm ∧
          absDiff h.primary.y h.mating.y ≤ h.toleranceUm)

def checkAllCoaxial (holes : List HolePairUm) : Bool :=
  holes.all checkCoaxiality

def verifyAssembly (spec : AssemblySpec) : Bool :=
  checkEnvelope spec.envelope &&
  checkWallThickness spec.minWallUm &&
  checkClearance spec.pcbToBossClearanceUm &&
  checkHardwareClearance spec.standoffClearanceUm &&
  checkClearance spec.esp32ToOledClearanceUm &&
  checkAllCoaxial spec.mountingHoles

structure AllInvariantsHold (spec : AssemblySpec) : Prop where
  envelopeXPos : 0 < spec.envelope.x
  envelopeXMax : spec.envelope.x ≤ maxBuildAxisUm
  envelopeYPos : 0 < spec.envelope.y
  envelopeYMax : spec.envelope.y ≤ maxBuildAxisUm
  envelopeZPos : 0 < spec.envelope.z
  envelopeZMax : spec.envelope.z ≤ maxBuildAxisUm
  wallOk : spec.minWallUm ≥ minAllowedWallUm
  pcbToBossOk : spec.pcbToBossClearanceUm ≥ minAllowedClearanceUm
  standoffOk : spec.standoffClearanceUm ≥ minAllowedHardwareClearanceUm
  esp32ToOledOk : spec.esp32ToOledClearanceUm ≥ minAllowedClearanceUm
  holesCoaxial : ∀ h ∈ spec.mountingHoles,
    0 ≤ h.toleranceUm ∧
    absDiff h.primary.x h.mating.x ≤ h.toleranceUm ∧
    absDiff h.primary.y h.mating.y ≤ h.toleranceUm

/-! ## Soundness & Completeness Theorems -/

theorem checkEnvelope_iff (e : EnvelopeUm) :
    checkEnvelope e = true ↔
      0 < e.x ∧ e.x ≤ maxBuildAxisUm ∧
      0 < e.y ∧ e.y ≤ maxBuildAxisUm ∧
      0 < e.z ∧ e.z ≤ maxBuildAxisUm := by
  simp [checkEnvelope]

theorem checkWallThickness_iff (wallUm : Int) :
    checkWallThickness wallUm = true ↔ wallUm ≥ minAllowedWallUm := by
  simp [checkWallThickness]

theorem checkClearance_iff (clearanceUm : Int) :
    checkClearance clearanceUm = true ↔ clearanceUm ≥ minAllowedClearanceUm := by
  simp [checkClearance]

theorem checkHardwareClearance_iff (clearanceUm : Int) :
    checkHardwareClearance clearanceUm = true ↔ clearanceUm ≥ minAllowedHardwareClearanceUm := by
  simp [checkHardwareClearance]

theorem checkCoaxiality_iff (h : HolePairUm) :
    checkCoaxiality h = true ↔
      0 ≤ h.toleranceUm ∧
      absDiff h.primary.x h.mating.x ≤ h.toleranceUm ∧
      absDiff h.primary.y h.mating.y ≤ h.toleranceUm := by
  simp [checkCoaxiality]

theorem checkAllCoaxial_iff (holes : List HolePairUm) :
    checkAllCoaxial holes = true ↔
      ∀ h ∈ holes,
        0 ≤ h.toleranceUm ∧
        absDiff h.primary.x h.mating.x ≤ h.toleranceUm ∧
        absDiff h.primary.y h.mating.y ≤ h.toleranceUm := by
  unfold checkAllCoaxial
  simp [List.all_eq_true, checkCoaxiality_iff]

theorem verifyAssembly_sound_complete (spec : AssemblySpec) :
    verifyAssembly spec = true ↔ AllInvariantsHold spec := by
  constructor
  · intro h
    unfold verifyAssembly at h
    simp only [Bool.and_eq_true] at h
    rcases h with ⟨⟨⟨⟨⟨hEnv, hWall⟩, hPcb⟩, hStand⟩, hOled⟩, hHoles⟩
    have hE := (checkEnvelope_iff spec.envelope).mp hEnv
    rcases hE with ⟨hxPos, hxMax, hyPos, hyMax, hzPos, hzMax⟩
    exact {
      envelopeXPos := hxPos
      envelopeXMax := hxMax
      envelopeYPos := hyPos
      envelopeYMax := hyMax
      envelopeZPos := hzPos
      envelopeZMax := hzMax
      wallOk := (checkWallThickness_iff _).mp hWall
      pcbToBossOk := (checkClearance_iff _).mp hPcb
      standoffOk := (checkHardwareClearance_iff _).mp hStand
      esp32ToOledOk := (checkClearance_iff _).mp hOled
      holesCoaxial := (checkAllCoaxial_iff _).mp hHoles
    }
  · intro h
    unfold verifyAssembly
    simp only [Bool.and_eq_true]
    refine ⟨⟨⟨⟨⟨?_, ?_⟩, ?_⟩, ?_⟩, ?_⟩, ?_⟩
    · exact (checkEnvelope_iff spec.envelope).mpr
        ⟨h.envelopeXPos, h.envelopeXMax, h.envelopeYPos, h.envelopeYMax, h.envelopeZPos, h.envelopeZMax⟩
    · exact (checkWallThickness_iff _).mpr h.wallOk
    · exact (checkClearance_iff _).mpr h.pcbToBossOk
    · exact (checkHardwareClearance_iff _).mpr h.standoffOk
    · exact (checkClearance_iff _).mpr h.esp32ToOledOk
    · exact (checkAllCoaxial_iff _).mpr h.holesCoaxial

theorem absDiff_eq_zero (a : Int) : absDiff a a = 0 := by
  unfold absDiff
  omega

theorem checkCoaxiality_exact_match (label : String) (p : Vec2Um) (tol : Int) (htol : 0 ≤ tol) :
    checkCoaxiality { label := label, primary := p, mating := p, toleranceUm := tol } = true := by
  rw [checkCoaxiality_iff]
  simp [absDiff_eq_zero, htol]

/-! ## Concrete `rev-0003` Specification: ESP32 Smart Enclosure + Custom Carrier PCB -/

/-- Exact integer micron encoding of BuilderFlow `rev-0003`:
    - Outer envelope: 74.0 × 46.0 × 22.4 mm (74000 × 46000 × 22400 µm)
    - Minimum wall thickness: 1.34 mm (1340 µm)
    - PCB-to-boss radial clearance: 0.8 mm (800 µm)
    - Standoff mating clearance: 0.2 mm (200 µm)
    - ESP32-to-OLED vertical clearance: 2.1 mm (2100 µm)
    - M3 mounting holes at (±22.0, ±14.5) mm (±22000, ±14500 µm) -/
def rev0003Spec : AssemblySpec := {
  name := "rev-0003"
  envelope := { x := 74000, y := 46000, z := 22400 }
  minWallUm := 1340
  pcbToBossClearanceUm := 800
  standoffClearanceUm := 200
  esp32ToOledClearanceUm := 2100
  mountingHoles := [
    { label := "m3_fr", primary := { x :=  22000, y :=  14500 }, mating := { x :=  22000, y :=  14500 }, toleranceUm := 100 },
    { label := "m3_fl", primary := { x := -22000, y :=  14500 }, mating := { x := -22000, y :=  14500 }, toleranceUm := 100 },
    { label := "m3_bl", primary := { x := -22000, y := -14500 }, mating := { x := -22000, y := -14500 }, toleranceUm := 100 },
    { label := "m3_br", primary := { x :=  22000, y := -14500 }, mating := { x :=  22000, y := -14500 }, toleranceUm := 100 }
  ]
}

theorem rev0003_verified : verifyAssembly rev0003Spec = true := by decide

theorem rev0003_all_invariants : AllInvariantsHold rev0003Spec :=
  (verifyAssembly_sound_complete rev0003Spec).mp rev0003_verified

theorem rev0003_volume_margin :
    rev0003Spec.envelope.x < maxBuildAxisUm ∧
    rev0003Spec.envelope.y < maxBuildAxisUm ∧
    rev0003Spec.envelope.z < maxBuildAxisUm := by
  decide

end BuilderFlow.AssemblySpec
