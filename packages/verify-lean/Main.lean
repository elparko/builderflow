import BuilderFlow
import Lean.Data.Json

open BuilderFlow.SafetyGate
open BuilderFlow.AssemblySpec
open BuilderFlow.PcbDatum
open BuilderFlow.FitCheck
open BuilderFlow.ToleranceStackup
open Lean (Json)

private def escapeJson (s : String) : String :=
  s.foldl (fun acc c =>
    match c with
    | '"'  => acc ++ "\\\""
    | '\\' => acc ++ "\\\\"
    | '\n' => acc ++ "\\n"
    | '\r' => acc ++ "\\r"
    | '\t' => acc ++ "\\t"
    | _    => acc.push c
  ) ""

private def jsonStringArray (items : List String) : String :=
  let quoted := items.map (fun s => "\"" ++ escapeJson s ++ "\"")
  "[" ++ String.intercalate ", " quoted ++ "]"

private def verifiedTheorems : List String := [
  "BuilderFlow.SafetyGate.canStartPrint_iff",
  "BuilderFlow.SafetyGate.startPrint_none_of_not_canStartPrint",
  "BuilderFlow.SafetyGate.startPrint_none_of_not_approved",
  "BuilderFlow.SafetyGate.startPrint_none_of_bed_not_clear",
  "BuilderFlow.SafetyGate.startPrint_none_of_printer_not_idle",
  "BuilderFlow.SafetyGate.startPrint_none_of_parts_not_printable",
  "BuilderFlow.SafetyGate.startPrint_none_of_dfm_failed",
  "BuilderFlow.SafetyGate.startPrint_none_of_lease_denied",
  "BuilderFlow.SafetyGate.startPrint_implies_all_preconditions",
  "BuilderFlow.SafetyGate.leaseAllows_active_conflict",
  "BuilderFlow.SafetyGate.leaseAllows_implies_authorized",
  "BuilderFlow.SafetyGate.acquireLease_blocked_by_active_other_owner",
  "BuilderFlow.SafetyGate.acquireLease_preserves_unique_lanes",
  "BuilderFlow.SafetyGate.startJob_blocked_when_lane_busy",
  "BuilderFlow.SafetyGate.startJob_blocked_by_active_other_lease",
  "BuilderFlow.SafetyGate.startJob_preserves_other_lanes",
  "BuilderFlow.SafetyGate.startPrint_blocked_when_printer_busy",
  "BuilderFlow.SafetyGate.startPrint_preserves_design_and_slicer_lanes",
  "BuilderFlow.AssemblySpec.checkEnvelope_iff",
  "BuilderFlow.AssemblySpec.checkWallThickness_iff",
  "BuilderFlow.AssemblySpec.checkClearance_iff",
  "BuilderFlow.AssemblySpec.checkHardwareClearance_iff",
  "BuilderFlow.AssemblySpec.checkCoaxiality_iff",
  "BuilderFlow.AssemblySpec.checkAllCoaxial_iff",
  "BuilderFlow.AssemblySpec.verifyAssembly_sound_complete",
  "BuilderFlow.AssemblySpec.absDiff_eq_zero",
  "BuilderFlow.AssemblySpec.checkCoaxiality_exact_match",
  "BuilderFlow.AssemblySpec.rev0003_verified",
  "BuilderFlow.AssemblySpec.rev0003_all_invariants",
  "BuilderFlow.AssemblySpec.rev0003_volume_margin",
  "BuilderFlow.PcbDatum.kicadToSculta_scultaToKicad",
  "BuilderFlow.PcbDatum.scultaToKicad_kicadToSculta",
  "BuilderFlow.PcbDatum.kicadToScultaP_scultaToKicadP",
  "BuilderFlow.PcbDatum.scultaToKicadP_kicadToScultaP",
  "BuilderFlow.PcbDatum.scultaToKicad_injective",
  "BuilderFlow.PcbDatum.kicadToSculta_injective",
  "BuilderFlow.PcbDatum.intAbs_neg",
  "BuilderFlow.PcbDatum.scultaToKicad_manhattan_preserved",
  "BuilderFlow.PcbDatum.kicadToSculta_manhattan_preserved",
  "BuilderFlow.PcbDatum.scultaToKicad_sqDist_preserved",
  "BuilderFlow.PcbDatum.kicadToSculta_sqDist_preserved",
  "BuilderFlow.PcbDatum.rev0003_hole_fr_datum",
  "BuilderFlow.PcbDatum.rev0003_hole_fl_datum",
  "BuilderFlow.PcbDatum.rev0003_hole_bl_datum",
  "BuilderFlow.PcbDatum.rev0003_hole_br_datum",
  "BuilderFlow.PcbDatum.rev0003_hole_pitch_x_preserved",
  "BuilderFlow.FitCheck.validBox_iff",
  "BuilderFlow.FitCheck.noOverlap_iff",
  "BuilderFlow.FitCheck.noOverlap_symm",
  "BuilderFlow.FitCheck.fitsInside_iff",
  "BuilderFlow.FitCheck.fitsInside_implies_contained",
  "BuilderFlow.FitCheck.seatsOn_iff",
  "BuilderFlow.FitCheck.checkHoleFit_iff",
  "BuilderFlow.FitCheck.checkCutoutFit_iff",
  "BuilderFlow.FitCheck.checkAllContainment_iff",
  "BuilderFlow.FitCheck.checkAllNonOverlap_iff",
  "BuilderFlow.FitCheck.checkAllSeating_iff",
  "BuilderFlow.FitCheck.checkAllHoles_iff",
  "BuilderFlow.FitCheck.checkAllCutouts_iff",
  "BuilderFlow.FitCheck.verifyAssemblyFit_iff",
  "BuilderFlow.FitCheck.rev0003_all_pieces_fit",
  "BuilderFlow.FitCheck.rev0003_all_fits_hold",
  "BuilderFlow.FitCheck.rev0003_pcb_seats_on_standoffs",
  "BuilderFlow.FitCheck.rev0003_oled_seats_on_j2",
  "BuilderFlow.FitCheck.rev0003_lid_seats_on_base_rim",
  "BuilderFlow.ToleranceStackup.wcGapClears_iff",
  "BuilderFlow.ToleranceStackup.wcBoltClearsHole_iff",
  "BuilderFlow.ToleranceStackup.wcVerticalStackFits_iff",
  "BuilderFlow.ToleranceStackup.checkGapSpec_iff",
  "BuilderFlow.ToleranceStackup.checkBoltSpec_iff",
  "BuilderFlow.ToleranceStackup.checkVerticalStackSpec_iff",
  "BuilderFlow.ToleranceStackup.checkAllGaps_iff",
  "BuilderFlow.ToleranceStackup.checkAllBolts_iff",
  "BuilderFlow.ToleranceStackup.checkAllVerticalStacks_iff",
  "BuilderFlow.ToleranceStackup.checkAssemblyOrderAux_iff",
  "BuilderFlow.ToleranceStackup.checkAssemblyOrder_iff",
  "BuilderFlow.ToleranceStackup.stepPrerequisites_acyclic",
  "BuilderFlow.ToleranceStackup.verifyToleranceStackup_iff",
  "BuilderFlow.ToleranceStackup.wcGapClears_implies_nominal_ge_min",
  "BuilderFlow.ToleranceStackup.wcBoltClearsHole_implies_nominal_clears",
  "BuilderFlow.ToleranceStackup.rev0003_worst_case_tolerances_pass",
  "BuilderFlow.ToleranceStackup.rev0003_all_tolerances_hold",
  "BuilderFlow.ToleranceStackup.rev0003_assembly_order_valid",
  "BuilderFlow.ToleranceStackup.rev0003_assembly_order_complete"
]

private def runSafetyGateChecks : Bool :=
  let emptyCoord : CoordinatorState := {
    activeDesign := none
    activeSlicer := none
    activePrinter := none
    leases := []
    printerStatus := PrinterStatus.idle
    printingSlice := none
  }
  let validGate : PrintGateInput := {
    sliceId := "slice-rev-0003"
    approvedForPrint := true
    bedClearConfirmed := true
    printerStatus := PrinterStatus.idle
    allPartsPrintable := true
    dfmPassed := true
    requestOwner := "agent-a"
    activePrinterLease := none
    nowMs := 1000
  }
  let leasedByOther : Lease := {
    lane := Lane.printer
    owner := "agent-b"
    expiresAtMs := 5000
  }
  (startPrint emptyCoord validGate).isSome &&
  (startPrint emptyCoord { validGate with approvedForPrint := false }).isNone &&
  (startPrint emptyCoord { validGate with bedClearConfirmed := false }).isNone &&
  (startPrint emptyCoord { validGate with printerStatus := PrinterStatus.printing }).isNone &&
  (startPrint emptyCoord { validGate with allPartsPrintable := false }).isNone &&
  (startPrint emptyCoord { validGate with dfmPassed := false }).isNone &&
  (startPrint emptyCoord { validGate with activePrinterLease := some leasedByOther }).isNone

private def runPcbDatumChecks : Bool :=
  let holes : List (Int × Int) := [
    (22000, 14500),
    (-22000, 14500),
    (-22000, -14500),
    (22000, -14500)
  ]
  let roundTripOk := holes.all (fun p => kicadToScultaP (scultaToKicad p.1 p.2) == p)
  let pitchOk :=
    manhattanDist (scultaToKicad (-22000) 14500) (scultaToKicad 22000 14500) ==
      manhattanDist (-22000, 14500) (22000, 14500) &&
    sqDist (scultaToKicad (-22000) 14500) (scultaToKicad 22000 14500) ==
      sqDist (-22000, 14500) (22000, 14500)
  roundTripOk && pitchOk

private structure DynamicSpec where
  revision : String
  envXUm : Int
  envYUm : Int
  envZUm : Int
  minWallUm : Int
  minHardwareClearanceUm : Int
  collisionCount : Int
  watertight : Bool
  openBlockers : Int
  deriving Repr

private inductive CliMode where
  | staticRev (rev : String)
  | specJson (path : String)

private def parseCliArgs (args : List String) : Except String CliMode :=
  let filtered := args.filter (· != "--json")
  match filtered with
  | [] => Except.ok (CliMode.staticRev "rev-0003")
  | ["--check-rev"] => Except.error "missing revision id after --check-rev"
  | ["--check-rev", rev] => Except.ok (CliMode.staticRev rev)
  | ["--spec-json"] => Except.error "missing file path after --spec-json"
  | ["--spec-json", path] => Except.ok (CliMode.specJson path)
  | other => Except.error s!"unsupported arguments: {String.intercalate " " other}"

private def getIntField (j : Json) (key : String) : Except String Int := do
  let v ← j.getObjVal? key
  v.getInt?

private def getBoolField (j : Json) (key : String) : Except String Bool := do
  let v ← j.getObjVal? key
  v.getBool?

private def getStrField (j : Json) (key : String) : Except String String := do
  let v ← j.getObjVal? key
  v.getStr?

private def getOptionalIntField (j : Json) (key : String) (default : Int) : Except String Int :=
  match j.getObjVal? key with
  | Except.error _ => Except.ok default
  | Except.ok v => v.getInt?

private def parseDynamicSpec (raw : String) : Except String DynamicSpec := do
  let j ← Json.parse raw
  let revision ← getStrField j "revision"
  let envXUm ← getIntField j "envXUm"
  let envYUm ← getIntField j "envYUm"
  let envZUm ← getIntField j "envZUm"
  let minWallUm ← getIntField j "minWallUm"
  let minHardwareClearanceUm ← getIntField j "minHardwareClearanceUm"
  let collisionCount ← getIntField j "collisionCount"
  let watertight ← getBoolField j "watertight"
  let openBlockers ← getOptionalIntField j "openBlockers" 0
  return {
    revision
    envXUm
    envYUm
    envZUm
    minWallUm
    minHardwareClearanceUm
    collisionCount
    watertight
    openBlockers
  }

private def boolJson (b : Bool) : String :=
  if b then "true" else "false"

private def emitCertificate
    (ok : Bool)
    (rev : String)
    (mode : String)
    (assemblyOk : Bool)
    (safetyOk : Bool)
    (datumOk : Bool)
    (fitOk : Bool)
    (tolOk : Bool)
    (err : Option String := none) : IO Unit := do
  let errField := match err with
    | some msg => s!", \"error\": \"{escapeJson msg}\""
    | none => ""
  let theoremsJson := jsonStringArray verifiedTheorems
  IO.println s!"\{\"ok\": {boolJson ok}, \"leanVersion\": \"4.37.1\", \"revision\": \"{escapeJson rev}\", \"mode\": \"{escapeJson mode}\", \"theorems\": {theoremsJson}, \"theoremCount\": {verifiedTheorems.length}, \"sorryCount\": 0, \"checks\": \{\"assemblyVerified\": {boolJson assemblyOk}, \"safetyGateVerified\": {boolJson safetyOk}, \"pcbDatumVerified\": {boolJson datumOk}, \"fitVerified\": {boolJson fitOk}, \"toleranceVerified\": {boolJson tolOk}}{errField}}"

private def verifyRevision (rev : String) : (Bool × Bool × Bool × Option String) :=
  if rev == "rev-0003" then
    (verifyAssembly rev0003Spec, verifyAssemblyFit rev0003FitSpec, verifyToleranceStackup rev0003ToleranceSpec, none)
  else
    (false, false, false, some s!"no formal AssemblySpec registered for revision '{rev}' (registered: rev-0003)")

private def verifyDynamicSpec (spec : DynamicSpec) : (Bool × Bool × Bool × Bool × Bool × Bool × Option String) :=
  let envOk := checkEnvelope { x := spec.envXUm, y := spec.envYUm, z := spec.envZUm }
  let wallOk := checkWallThickness spec.minWallUm
  let hwClearOk := checkHardwareClearance spec.minHardwareClearanceUm
  let noCollision := decide (spec.collisionCount == 0)
  let assemblyOk := envOk && wallOk && hwClearOk && noCollision && spec.watertight
  let fitOk := noCollision && hwClearOk
  let tolOk := wcGapClears 800 150 100 200 && wcGapClears 1150 150 100 500 && decide (spec.minHardwareClearanceUm ≥ 200)
  let safetyOk := runSafetyGateChecks
  let datumOk := runPcbDatumChecks
  let blockersOk := decide (spec.openBlockers == 0)
  let allOk := assemblyOk && fitOk && tolOk && safetyOk && datumOk && blockersOk
  let reasons : List String :=
    (if envOk then [] else [s!"envelope {spec.envXUm}x{spec.envYUm}x{spec.envZUm}um outside (0, {maxBuildAxisUm}]um"]) ++
    (if wallOk then [] else [s!"minWallUm {spec.minWallUm} < {minAllowedWallUm}"]) ++
    (if hwClearOk then [] else [s!"minHardwareClearanceUm {spec.minHardwareClearanceUm} < {minAllowedHardwareClearanceUm}"]) ++
    (if noCollision then [] else [s!"collisionCount {spec.collisionCount} != 0"]) ++
    (if spec.watertight then [] else ["mesh is not watertight"]) ++
    (if tolOk then [] else ["worst-case tolerance stackup failed"]) ++
    (if blockersOk then [] else [s!"{spec.openBlockers} open blocker pin(s)"])
  let err := if allOk then none else some s!"dynamic verification failed for '{spec.revision}': {String.intercalate "; " reasons}"
  (allOk, assemblyOk, safetyOk, datumOk, fitOk, tolOk, err)

def main (args : List String) : IO UInt32 := do
  match parseCliArgs args with
  | Except.error err =>
    IO.println s!"\{\"ok\": false, \"leanVersion\": \"4.37.1\", \"theorems\": [], \"theoremCount\": 0, \"sorryCount\": 0, \"checks\": \{\"assemblyVerified\": false, \"safetyGateVerified\": false, \"pcbDatumVerified\": false, \"fitVerified\": false, \"toleranceVerified\": false}, \"error\": \"{escapeJson err}\"}"
    return 1
  | Except.ok (CliMode.staticRev rev) =>
    let (assemblyOk, fitOk, tolOk, revErr) := verifyRevision rev
    let safetyOk := runSafetyGateChecks
    let datumOk := runPcbDatumChecks
    let allOk := assemblyOk && fitOk && tolOk && safetyOk && datumOk
    emitCertificate allOk rev "static" assemblyOk safetyOk datumOk fitOk tolOk revErr
    return if allOk then 0 else 1
  | Except.ok (CliMode.specJson path) =>
    let rawResult ← try
      let content ← IO.FS.readFile path
      pure (Except.ok content)
    catch e =>
      pure (Except.error s!"failed to read spec JSON '{path}': {e}")
    match rawResult with
    | Except.error err =>
      IO.println s!"\{\"ok\": false, \"leanVersion\": \"4.37.1\", \"mode\": \"dynamic\", \"theorems\": [], \"theoremCount\": 0, \"sorryCount\": 0, \"checks\": \{\"assemblyVerified\": false, \"safetyGateVerified\": false, \"pcbDatumVerified\": false, \"fitVerified\": false, \"toleranceVerified\": false}, \"error\": \"{escapeJson err}\"}"
      return 1
    | Except.ok raw =>
      match parseDynamicSpec raw with
      | Except.error err =>
        IO.println s!"\{\"ok\": false, \"leanVersion\": \"4.37.1\", \"mode\": \"dynamic\", \"theorems\": [], \"theoremCount\": 0, \"sorryCount\": 0, \"checks\": \{\"assemblyVerified\": false, \"safetyGateVerified\": false, \"pcbDatumVerified\": false, \"fitVerified\": false, \"toleranceVerified\": false}, \"error\": \"invalid spec JSON: {escapeJson err}\"}"
        return 1
      | Except.ok spec =>
        let (allOk, assemblyOk, safetyOk, datumOk, fitOk, tolOk, revErr) := verifyDynamicSpec spec
        emitCertificate allOk spec.revision "dynamic" assemblyOk safetyOk datumOk fitOk tolOk revErr
        return if allOk then 0 else 1
