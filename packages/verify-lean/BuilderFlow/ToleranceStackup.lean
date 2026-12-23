namespace BuilderFlow.ToleranceStackup

/-- Manufacturing tolerance budget in exact integer microns (`1 mm = 1000 µm`). -/
structure ManufacturingTolerances where
  fdmXyUm : Int := 150
  fdmZUm : Int := 100
  pcbFabUm : Int := 100
  insertUm : Int := 50
  deriving Repr, DecidableEq

/-- Worst-case 1D gap clearance check: even when both tolerances stack unfavorably,
    residual clearance remains at least `minResidualUm`. -/
def wcGapClears (nominalGapUm tolA tolB minResidualUm : Int) : Bool :=
  decide (0 ≤ tolA ∧ 0 ≤ tolB ∧ 0 ≤ minResidualUm ∧
          nominalGapUm - tolA - tolB ≥ minResidualUm)

/-- Worst-case fastener-in-hole clearance check: smallest allowed hole (MMC) minus
    largest allowed shaft (MMC) remains at least `minClearanceUm`. -/
def wcBoltClearsHole (holeDiaUm holeTolUm shaftDiaUm shaftTolUm minClearanceUm : Int) : Bool :=
  decide (0 ≤ holeTolUm ∧ 0 ≤ shaftTolUm ∧ 0 ≤ minClearanceUm ∧
          (holeDiaUm - holeTolUm) - (shaftDiaUm + shaftTolUm) ≥ minClearanceUm)

/-- Worst-case vertical (Z) stackup check inside a closed enclosure: smallest allowed
    cavity height minus largest allowed stacked assembly height remains at least `minMarginUm`. -/
def wcVerticalStackFits
    (cavityHeightUm stackNominalUm numInterfaces fdmZUm pcbThickTolUm minMarginUm : Int) : Bool :=
  decide (0 ≤ numInterfaces ∧ 0 ≤ fdmZUm ∧ 0 ≤ pcbThickTolUm ∧ 0 ≤ minMarginUm ∧
          cavityHeightUm - fdmZUm - (stackNominalUm + numInterfaces * fdmZUm + pcbThickTolUm) ≥ minMarginUm)

/-- Physical 5-step assembly sequence for the enclosure + carrier PCB + OLED stack. -/
inductive AssemblyStep where
  | m3HeatSetInserts
  | pcbOnStandoffs
  | oledOnJ2Riser
  | lidOnBaseRim
  | lidM3Screws
  deriving Repr, DecidableEq

/-- Topological stage index (1..5) witnessing strict acyclicity of dependencies. -/
def stepIndex : AssemblyStep → Nat
  | .m3HeatSetInserts => 1
  | .pcbOnStandoffs   => 2
  | .oledOnJ2Riser    => 3
  | .lidOnBaseRim     => 4
  | .lidM3Screws      => 5

/-- Direct and physical prerequisites required before each assembly step can execute. -/
def stepPrerequisites : AssemblyStep → List AssemblyStep
  | .m3HeatSetInserts => []
  | .pcbOnStandoffs   => [.m3HeatSetInserts]
  | .oledOnJ2Riser    => [.pcbOnStandoffs]
  | .lidOnBaseRim     => [.m3HeatSetInserts, .pcbOnStandoffs, .oledOnJ2Riser]
  | .lidM3Screws      => [.m3HeatSetInserts, .lidOnBaseRim]

/-- Checks that each step appears at most once and all of its prerequisites are already installed. -/
def checkAssemblyOrderAux (installed : List AssemblyStep) : List AssemblyStep → Bool
  | [] => true
  | s :: rest =>
    decide (s ∉ installed ∧ ∀ p ∈ stepPrerequisites s, p ∈ installed) &&
    checkAssemblyOrderAux (s :: installed) rest

def checkAssemblyOrder (steps : List AssemblyStep) : Bool :=
  checkAssemblyOrderAux [] steps

structure GapSpec where
  label : String
  nominalGapUm : Int
  tolA : Int
  tolB : Int
  minResidualUm : Int
  deriving Repr, DecidableEq

structure BoltHoleSpec where
  label : String
  holeDiaUm : Int
  holeTolUm : Int
  shaftDiaUm : Int
  shaftTolUm : Int
  minClearanceUm : Int
  deriving Repr, DecidableEq

structure VerticalStackSpec where
  label : String
  cavityHeightUm : Int
  stackNominalUm : Int
  numInterfaces : Int
  fdmZUm : Int
  pcbThickTolUm : Int
  minMarginUm : Int
  deriving Repr, DecidableEq

def checkGapSpec (g : GapSpec) : Bool :=
  wcGapClears g.nominalGapUm g.tolA g.tolB g.minResidualUm

def checkBoltSpec (b : BoltHoleSpec) : Bool :=
  wcBoltClearsHole b.holeDiaUm b.holeTolUm b.shaftDiaUm b.shaftTolUm b.minClearanceUm

def checkVerticalStackSpec (v : VerticalStackSpec) : Bool :=
  wcVerticalStackFits v.cavityHeightUm v.stackNominalUm v.numInterfaces
    v.fdmZUm v.pcbThickTolUm v.minMarginUm

def checkAllGaps (xs : List GapSpec) : Bool :=
  xs.all checkGapSpec

def checkAllBolts (xs : List BoltHoleSpec) : Bool :=
  xs.all checkBoltSpec

def checkAllVerticalStacks (xs : List VerticalStackSpec) : Bool :=
  xs.all checkVerticalStackSpec

/-- Complete worst-case tolerance stackup & assembly sequence verification specification. -/
structure ToleranceSpec where
  name : String
  tolerances : ManufacturingTolerances
  gapChecks : List GapSpec
  boltChecks : List BoltHoleSpec
  verticalStackChecks : List VerticalStackSpec
  assemblyOrder : List AssemblyStep
  deriving Repr, DecidableEq

def verifyToleranceStackup (spec : ToleranceSpec) : Bool :=
  checkAllGaps spec.gapChecks &&
  checkAllBolts spec.boltChecks &&
  checkAllVerticalStacks spec.verticalStackChecks &&
  checkAssemblyOrder spec.assemblyOrder

/-- Propositional feasibility predicate for an assembly step sequence. -/
def AssemblyOrderValidAux (installed : List AssemblyStep) : List AssemblyStep → Prop
  | [] => True
  | s :: rest =>
    (s ∉ installed ∧ ∀ p ∈ stepPrerequisites s, p ∈ installed) ∧
    AssemblyOrderValidAux (s :: installed) rest

def AssemblyOrderValid (steps : List AssemblyStep) : Prop :=
  AssemblyOrderValidAux [] steps

/-- Propositional specification equivalent to `verifyToleranceStackup spec = true`. -/
structure AllTolerancesHold (spec : ToleranceSpec) : Prop where
  gapsOk : ∀ g ∈ spec.gapChecks,
    0 ≤ g.tolA ∧ 0 ≤ g.tolB ∧ 0 ≤ g.minResidualUm ∧
    g.nominalGapUm - g.tolA - g.tolB ≥ g.minResidualUm
  boltsOk : ∀ b ∈ spec.boltChecks,
    0 ≤ b.holeTolUm ∧ 0 ≤ b.shaftTolUm ∧ 0 ≤ b.minClearanceUm ∧
    (b.holeDiaUm - b.holeTolUm) - (b.shaftDiaUm + b.shaftTolUm) ≥ b.minClearanceUm
  verticalStacksOk : ∀ v ∈ spec.verticalStackChecks,
    0 ≤ v.numInterfaces ∧ 0 ≤ v.fdmZUm ∧ 0 ≤ v.pcbThickTolUm ∧ 0 ≤ v.minMarginUm ∧
    v.cavityHeightUm - v.fdmZUm - (v.stackNominalUm + v.numInterfaces * v.fdmZUm + v.pcbThickTolUm) ≥ v.minMarginUm
  assemblyOrderOk : AssemblyOrderValid spec.assemblyOrder

/-! ## Soundness, Completeness & Acyclicity Theorems -/

theorem wcGapClears_iff (nominalGapUm tolA tolB minResidualUm : Int) :
    wcGapClears nominalGapUm tolA tolB minResidualUm = true ↔
      0 ≤ tolA ∧ 0 ≤ tolB ∧ 0 ≤ minResidualUm ∧
      nominalGapUm - tolA - tolB ≥ minResidualUm := by
  simp [wcGapClears]

theorem wcBoltClearsHole_iff (holeDiaUm holeTolUm shaftDiaUm shaftTolUm minClearanceUm : Int) :
    wcBoltClearsHole holeDiaUm holeTolUm shaftDiaUm shaftTolUm minClearanceUm = true ↔
      0 ≤ holeTolUm ∧ 0 ≤ shaftTolUm ∧ 0 ≤ minClearanceUm ∧
      (holeDiaUm - holeTolUm) - (shaftDiaUm + shaftTolUm) ≥ minClearanceUm := by
  simp [wcBoltClearsHole]

theorem wcVerticalStackFits_iff
    (cavityHeightUm stackNominalUm numInterfaces fdmZUm pcbThickTolUm minMarginUm : Int) :
    wcVerticalStackFits cavityHeightUm stackNominalUm numInterfaces fdmZUm pcbThickTolUm minMarginUm = true ↔
      0 ≤ numInterfaces ∧ 0 ≤ fdmZUm ∧ 0 ≤ pcbThickTolUm ∧ 0 ≤ minMarginUm ∧
      cavityHeightUm - fdmZUm - (stackNominalUm + numInterfaces * fdmZUm + pcbThickTolUm) ≥ minMarginUm := by
  simp [wcVerticalStackFits]

theorem checkGapSpec_iff (g : GapSpec) :
    checkGapSpec g = true ↔
      0 ≤ g.tolA ∧ 0 ≤ g.tolB ∧ 0 ≤ g.minResidualUm ∧
      g.nominalGapUm - g.tolA - g.tolB ≥ g.minResidualUm :=
  wcGapClears_iff g.nominalGapUm g.tolA g.tolB g.minResidualUm

theorem checkBoltSpec_iff (b : BoltHoleSpec) :
    checkBoltSpec b = true ↔
      0 ≤ b.holeTolUm ∧ 0 ≤ b.shaftTolUm ∧ 0 ≤ b.minClearanceUm ∧
      (b.holeDiaUm - b.holeTolUm) - (b.shaftDiaUm + b.shaftTolUm) ≥ b.minClearanceUm :=
  wcBoltClearsHole_iff b.holeDiaUm b.holeTolUm b.shaftDiaUm b.shaftTolUm b.minClearanceUm

theorem checkVerticalStackSpec_iff (v : VerticalStackSpec) :
    checkVerticalStackSpec v = true ↔
      0 ≤ v.numInterfaces ∧ 0 ≤ v.fdmZUm ∧ 0 ≤ v.pcbThickTolUm ∧ 0 ≤ v.minMarginUm ∧
      v.cavityHeightUm - v.fdmZUm - (v.stackNominalUm + v.numInterfaces * v.fdmZUm + v.pcbThickTolUm) ≥ v.minMarginUm :=
  wcVerticalStackFits_iff v.cavityHeightUm v.stackNominalUm v.numInterfaces
    v.fdmZUm v.pcbThickTolUm v.minMarginUm

theorem checkAllGaps_iff (xs : List GapSpec) :
    checkAllGaps xs = true ↔
      ∀ g ∈ xs,
        0 ≤ g.tolA ∧ 0 ≤ g.tolB ∧ 0 ≤ g.minResidualUm ∧
        g.nominalGapUm - g.tolA - g.tolB ≥ g.minResidualUm := by
  unfold checkAllGaps
  simp [List.all_eq_true, checkGapSpec_iff]

theorem checkAllBolts_iff (xs : List BoltHoleSpec) :
    checkAllBolts xs = true ↔
      ∀ b ∈ xs,
        0 ≤ b.holeTolUm ∧ 0 ≤ b.shaftTolUm ∧ 0 ≤ b.minClearanceUm ∧
        (b.holeDiaUm - b.holeTolUm) - (b.shaftDiaUm + b.shaftTolUm) ≥ b.minClearanceUm := by
  unfold checkAllBolts
  simp [List.all_eq_true, checkBoltSpec_iff]

theorem checkAllVerticalStacks_iff (xs : List VerticalStackSpec) :
    checkAllVerticalStacks xs = true ↔
      ∀ v ∈ xs,
        0 ≤ v.numInterfaces ∧ 0 ≤ v.fdmZUm ∧ 0 ≤ v.pcbThickTolUm ∧ 0 ≤ v.minMarginUm ∧
        v.cavityHeightUm - v.fdmZUm - (v.stackNominalUm + v.numInterfaces * v.fdmZUm + v.pcbThickTolUm) ≥ v.minMarginUm := by
  unfold checkAllVerticalStacks
  simp [List.all_eq_true, checkVerticalStackSpec_iff]

theorem checkAssemblyOrderAux_iff (installed steps : List AssemblyStep) :
    checkAssemblyOrderAux installed steps = true ↔ AssemblyOrderValidAux installed steps := by
  induction steps generalizing installed with
  | nil => simp [checkAssemblyOrderAux, AssemblyOrderValidAux]
  | cons s rest ih =>
    simp [checkAssemblyOrderAux, AssemblyOrderValidAux, Bool.and_eq_true, ih]

theorem checkAssemblyOrder_iff (steps : List AssemblyStep) :
    checkAssemblyOrder steps = true ↔ AssemblyOrderValid steps :=
  checkAssemblyOrderAux_iff [] steps

/-- Every prerequisite has a strictly smaller topological stage index, proving the
    assembly dependency graph is strictly acyclic (a DAG). -/
theorem stepPrerequisites_acyclic (s p : AssemblyStep) (hp : p ∈ stepPrerequisites s) :
    stepIndex p < stepIndex s := by
  cases s <;> cases p <;> simp [stepPrerequisites, stepIndex] at hp ⊢

theorem verifyToleranceStackup_iff (spec : ToleranceSpec) :
    verifyToleranceStackup spec = true ↔ AllTolerancesHold spec := by
  constructor
  · intro h
    unfold verifyToleranceStackup at h
    simp only [Bool.and_eq_true] at h
    rcases h with ⟨⟨⟨hGaps, hBolts⟩, hVert⟩, hOrder⟩
    exact {
      gapsOk           := (checkAllGaps_iff _).mp hGaps
      boltsOk          := (checkAllBolts_iff _).mp hBolts
      verticalStacksOk := (checkAllVerticalStacks_iff _).mp hVert
      assemblyOrderOk  := (checkAssemblyOrder_iff _).mp hOrder
    }
  · intro h
    unfold verifyToleranceStackup
    simp only [Bool.and_eq_true]
    exact ⟨⟨⟨(checkAllGaps_iff _).mpr h.gapsOk,
             (checkAllBolts_iff _).mpr h.boltsOk⟩,
             (checkAllVerticalStacks_iff _).mpr h.verticalStacksOk⟩,
             (checkAssemblyOrder_iff _).mpr h.assemblyOrderOk⟩

theorem wcGapClears_implies_nominal_ge_min (nominalGapUm tolA tolB minResidualUm : Int)
    (h : wcGapClears nominalGapUm tolA tolB minResidualUm = true) :
    nominalGapUm ≥ minResidualUm := by
  have hc := (wcGapClears_iff nominalGapUm tolA tolB minResidualUm).mp h
  omega

theorem wcBoltClearsHole_implies_nominal_clears
    (holeDiaUm holeTolUm shaftDiaUm shaftTolUm minClearanceUm : Int)
    (h : wcBoltClearsHole holeDiaUm holeTolUm shaftDiaUm shaftTolUm minClearanceUm = true) :
    holeDiaUm - shaftDiaUm ≥ minClearanceUm := by
  have hc := (wcBoltClearsHole_iff holeDiaUm holeTolUm shaftDiaUm shaftTolUm minClearanceUm).mp h
  omega

/-! ## Concrete `rev-0003` Worst-Case Tolerance Stackup Specification -/

/-- Exact integer micron worst-case tolerance budget and assembly order for BuilderFlow `rev-0003`
    (ESP32 Smart Enclosure + Custom Carrier PCB: ±150 µm FDM XY, ±100 µm FDM Z, ±100 µm PCB fab,
    ±50 µm M3 insert/screw). -/
def rev0003Tolerances : ManufacturingTolerances := {
  fdmXyUm  := 150
  fdmZUm   := 100
  pcbFabUm := 100
  insertUm := 50
}

def rev0003ToleranceSpec : ToleranceSpec := {
  name := "rev-0003"
  tolerances := rev0003Tolerances
  gapChecks := [
    -- Corner relief radial clearance: 800 - 150 - 100 = 550 µm ≥ 200 µm
    { label := "corner_relief_radial",
      nominalGapUm := 800, tolA := rev0003Tolerances.fdmXyUm,
      tolB := rev0003Tolerances.pcbFabUm, minResidualUm := 200 },
    -- PCB-to-cavity wall XY clearance: 800 - 150 - 100 = 550 µm ≥ 200 µm
    { label := "pcb_to_cavity_wall_xy",
      nominalGapUm := 800, tolA := rev0003Tolerances.fdmXyUm,
      tolB := rev0003Tolerances.pcbFabUm, minResidualUm := 200 },
    -- USB-C cutout margin: 1150 - 150 - 100 = 900 µm ≥ 500 µm
    { label := "usbc_cutout_margin",
      nominalGapUm := 1150, tolA := rev0003Tolerances.fdmXyUm,
      tolB := rev0003Tolerances.pcbFabUm, minResidualUm := 500 },
    -- ESP32-to-OLED vertical clearance: 2100 - 100 - 100 = 1900 µm ≥ 500 µm
    { label := "esp32_to_oled_vertical",
      nominalGapUm := 2100, tolA := rev0003Tolerances.fdmZUm,
      tolB := rev0003Tolerances.pcbFabUm, minResidualUm := 500 }
  ]
  boltChecks := [
    -- M3 screw in Ø3.2 mm PCB hole: (3200 - 100) - (3000 + 50) = 50 µm ≥ 50 µm
    { label := "m3_in_pcb_hole",
      holeDiaUm := 3200, holeTolUm := rev0003Tolerances.pcbFabUm,
      shaftDiaUm := 3000, shaftTolUm := rev0003Tolerances.insertUm,
      minClearanceUm := 50 },
    -- M3 screw in Ø3.4 mm lid hole: (3400 - 150) - (3000 + 50) = 200 µm ≥ 100 µm
    { label := "m3_in_lid_hole",
      holeDiaUm := 3400, holeTolUm := rev0003Tolerances.fdmXyUm,
      shaftDiaUm := 3000, shaftTolUm := rev0003Tolerances.insertUm,
      minClearanceUm := 100 }
  ]
  verticalStackChecks := [
    -- Closed cavity (2.6..18.2 mm = 15600 µm) vs floor-to-OLED stack (14000 µm),
    -- 3 FDM Z interfaces (3 × 100 µm), cavity FDM Z (100 µm), PCB thickness tol (100 µm):
    -- 15600 - 100 - (14000 + 300 + 100) = 1100 µm ≥ 500 µm
    { label := "cavity_z_stackup",
      cavityHeightUm := 15600, stackNominalUm := 14000, numInterfaces := 3,
      fdmZUm := rev0003Tolerances.fdmZUm, pcbThickTolUm := rev0003Tolerances.pcbFabUm,
      minMarginUm := 500 }
  ]
  assemblyOrder := [
    .m3HeatSetInserts,
    .pcbOnStandoffs,
    .oledOnJ2Riser,
    .lidOnBaseRim,
    .lidM3Screws
  ]
}

theorem rev0003_worst_case_tolerances_pass : verifyToleranceStackup rev0003ToleranceSpec = true := by
  decide

theorem rev0003_all_tolerances_hold : AllTolerancesHold rev0003ToleranceSpec :=
  (verifyToleranceStackup_iff rev0003ToleranceSpec).mp rev0003_worst_case_tolerances_pass

theorem rev0003_assembly_order_valid :
    checkAssemblyOrder rev0003ToleranceSpec.assemblyOrder = true := by
  decide

theorem rev0003_assembly_order_complete (s : AssemblyStep) :
    s ∈ rev0003ToleranceSpec.assemblyOrder := by
  cases s <;> decide

end BuilderFlow.ToleranceStackup
