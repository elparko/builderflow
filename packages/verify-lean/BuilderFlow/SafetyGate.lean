namespace BuilderFlow.SafetyGate

inductive Lane where
  | design
  | slicer
  | printer
  deriving DecidableEq, Repr

inductive PrinterStatus where
  | idle
  | printing
  | paused
  | fault
  | offline
  deriving DecidableEq, Repr

structure SliceApproval where
  sliceId : String
  approvedForPrint : Bool
  bedClearConfirmed : Bool
  deriving Repr, BEq

structure Lease where
  lane : Lane
  owner : String
  expiresAtMs : Nat
  deriving Repr, BEq

def Lease.isActive (lease : Lease) (nowMs : Nat) : Bool :=
  nowMs < lease.expiresAtMs

def leaseAllows (activeLease : Option Lease) (requestOwner : String) (nowMs : Nat) : Bool :=
  match activeLease with
  | none => true
  | some lease =>
    if lease.isActive nowMs then
      lease.owner == requestOwner
    else
      true

structure PrintGateInput where
  sliceId : String
  approvedForPrint : Bool
  bedClearConfirmed : Bool
  printerStatus : PrinterStatus
  allPartsPrintable : Bool
  dfmPassed : Bool
  requestOwner : String
  activePrinterLease : Option Lease
  nowMs : Nat
  deriving Repr

def PrintGateInput.printerIdle (s : PrintGateInput) : Bool :=
  s.printerStatus == PrinterStatus.idle

def PrintGateInput.leasePermits (s : PrintGateInput) : Bool :=
  leaseAllows s.activePrinterLease s.requestOwner s.nowMs

def canStartPrint (s : PrintGateInput) : Bool :=
  s.approvedForPrint &&
  s.bedClearConfirmed &&
  s.printerIdle &&
  s.allPartsPrintable &&
  s.dfmPassed &&
  s.leasePermits

structure CoordinatorState where
  activeDesign : Option String
  activeSlicer : Option String
  activePrinter : Option String
  leases : List Lease
  printerStatus : PrinterStatus
  printingSlice : Option String
  deriving Repr

def CoordinatorState.activeJob (c : CoordinatorState) (lane : Lane) : Option String :=
  match lane with
  | Lane.design => c.activeDesign
  | Lane.slicer => c.activeSlicer
  | Lane.printer => c.activePrinter

def CoordinatorState.setActiveJob (c : CoordinatorState) (lane : Lane) (jobId : Option String) : CoordinatorState :=
  match lane with
  | Lane.design => { c with activeDesign := jobId }
  | Lane.slicer => { c with activeSlicer := jobId }
  | Lane.printer => { c with activePrinter := jobId }

def findLease (leases : List Lease) (lane : Lane) : Option Lease :=
  leases.find? (fun l => l.lane == lane)

def CoordinatorState.leaseFor (c : CoordinatorState) (lane : Lane) : Option Lease :=
  findLease c.leases lane

def CoordinatorState.hasUniqueLeases (c : CoordinatorState) : Bool :=
  let lanes := c.leases.map (·.lane)
  lanes.Nodup

def startPrint (c : CoordinatorState) (s : PrintGateInput) : Option CoordinatorState :=
  if canStartPrint s then
    if c.printerStatus == PrinterStatus.idle &&
       c.activePrinter.isNone &&
       leaseAllows (c.leaseFor Lane.printer) s.requestOwner s.nowMs then
      some {
        c with
        activePrinter := some s.sliceId
        printerStatus := PrinterStatus.printing
        printingSlice := some s.sliceId
      }
    else
      none
  else
    none

def acquireLease (c : CoordinatorState) (lane : Lane) (owner : String) (expiresAtMs : Nat) (nowMs : Nat) :
    Option CoordinatorState :=
  if leaseAllows (c.leaseFor lane) owner nowMs then
    let remaining := c.leases.filter (fun l => l.lane != lane)
    some { c with leases := { lane := lane, owner := owner, expiresAtMs := expiresAtMs } :: remaining }
  else
    none

def startJob (c : CoordinatorState) (lane : Lane) (jobId : String) (owner : String) (nowMs : Nat) :
    Option CoordinatorState :=
  if (c.activeJob lane).isNone && leaseAllows (c.leaseFor lane) owner nowMs then
    some (c.setActiveJob lane (some jobId))
  else
    none

/-! ## Safety Gate Theorems -/

theorem canStartPrint_iff (s : PrintGateInput) :
    canStartPrint s = true ↔
      s.approvedForPrint = true ∧
      s.bedClearConfirmed = true ∧
      s.printerIdle = true ∧
      s.allPartsPrintable = true ∧
      s.dfmPassed = true ∧
      s.leasePermits = true := by
  unfold canStartPrint
  simp [Bool.and_eq_true, and_assoc]

theorem startPrint_none_of_not_canStartPrint (c : CoordinatorState) (s : PrintGateInput)
    (h : canStartPrint s = false) : startPrint c s = none := by
  simp [startPrint, h]

theorem startPrint_none_of_not_approved (c : CoordinatorState) (s : PrintGateInput)
    (h : s.approvedForPrint = false) : startPrint c s = none := by
  apply startPrint_none_of_not_canStartPrint
  simp [canStartPrint, h]

theorem startPrint_none_of_bed_not_clear (c : CoordinatorState) (s : PrintGateInput)
    (h : s.bedClearConfirmed = false) : startPrint c s = none := by
  apply startPrint_none_of_not_canStartPrint
  simp [canStartPrint, h]

theorem startPrint_none_of_printer_not_idle (c : CoordinatorState) (s : PrintGateInput)
    (h : s.printerStatus ≠ PrinterStatus.idle) : startPrint c s = none := by
  apply startPrint_none_of_not_canStartPrint
  unfold canStartPrint PrintGateInput.printerIdle
  have hFalse : (s.printerStatus == PrinterStatus.idle) = false := by
    cases hs : s.printerStatus <;> simp_all
  simp [hFalse]

theorem startPrint_none_of_parts_not_printable (c : CoordinatorState) (s : PrintGateInput)
    (h : s.allPartsPrintable = false) : startPrint c s = none := by
  apply startPrint_none_of_not_canStartPrint
  simp [canStartPrint, h]

theorem startPrint_none_of_dfm_failed (c : CoordinatorState) (s : PrintGateInput)
    (h : s.dfmPassed = false) : startPrint c s = none := by
  apply startPrint_none_of_not_canStartPrint
  simp [canStartPrint, h]

theorem startPrint_none_of_lease_denied (c : CoordinatorState) (s : PrintGateInput)
    (h : s.leasePermits = false) : startPrint c s = none := by
  apply startPrint_none_of_not_canStartPrint
  simp [canStartPrint, h]

theorem startPrint_implies_all_preconditions (c c' : CoordinatorState) (s : PrintGateInput)
    (h : startPrint c s = some c') :
    s.approvedForPrint = true ∧
    s.bedClearConfirmed = true ∧
    s.printerStatus = PrinterStatus.idle ∧
    s.allPartsPrintable = true ∧
    s.dfmPassed = true ∧
    s.leasePermits = true ∧
    c.printerStatus = PrinterStatus.idle ∧
    c.activePrinter = none ∧
    leaseAllows (c.leaseFor Lane.printer) s.requestOwner s.nowMs = true ∧
    c'.printerStatus = PrinterStatus.printing ∧
    c'.activePrinter = some s.sliceId := by
  unfold startPrint at h
  split at h
  · rename_i hGate
    split at h
    · rename_i hCoord
      cases h
      have hG := (canStartPrint_iff s).mp hGate
      rcases hG with ⟨hAppr, hBed, hIdle, hParts, hDfm, hLease⟩
      have hStatus : s.printerStatus = PrinterStatus.idle := by
        unfold PrintGateInput.printerIdle at hIdle
        exact eq_of_beq hIdle
      simp [Bool.and_eq_true] at hCoord
      rcases hCoord with ⟨⟨hCStatus, hCNone⟩, hCLease⟩
      exact ⟨hAppr, hBed, hStatus, hParts, hDfm, hLease,
             hCStatus, hCNone, hCLease, rfl, rfl⟩
    · simp at h
  · simp at h

/-! ## Lease Ownership & Lane Exclusivity Theorems -/

theorem leaseAllows_active_conflict (lease : Lease) (owner : String) (nowMs : Nat)
    (hActive : nowMs < lease.expiresAtMs) (hDiff : lease.owner ≠ owner) :
    leaseAllows (some lease) owner nowMs = false := by
  unfold leaseAllows Lease.isActive
  have hDec : decide (nowMs < lease.expiresAtMs) = true := decide_eq_true hActive
  simp [hDec, hDiff]

theorem leaseAllows_implies_authorized (lease : Lease) (owner : String) (nowMs : Nat)
    (h : leaseAllows (some lease) owner nowMs = true) :
    lease.owner = owner ∨ lease.expiresAtMs ≤ nowMs := by
  unfold leaseAllows Lease.isActive at h
  by_cases hLt : nowMs < lease.expiresAtMs
  · have hDec : decide (nowMs < lease.expiresAtMs) = true := decide_eq_true hLt
    simp [hDec] at h
    exact Or.inl h
  · exact Or.inr (Nat.le_of_not_lt hLt)

theorem acquireLease_blocked_by_active_other_owner
    (c : CoordinatorState) (lane : Lane) (existing : Lease)
    (owner : String) (expiresAtMs nowMs : Nat)
    (hFind : c.leaseFor lane = some existing)
    (hActive : nowMs < existing.expiresAtMs)
    (hDiff : existing.owner ≠ owner) :
    acquireLease c lane owner expiresAtMs nowMs = none := by
  unfold acquireLease
  rw [hFind]
  rw [leaseAllows_active_conflict existing owner nowMs hActive hDiff]
  rfl

theorem acquireLease_preserves_unique_lanes
    (c c' : CoordinatorState) (lane : Lane) (owner : String) (expiresAtMs nowMs : Nat)
    (hUniq : (c.leases.map (·.lane)).Nodup)
    (h : acquireLease c lane owner expiresAtMs nowMs = some c') :
    (c'.leases.map (·.lane)).Nodup := by
  unfold acquireLease at h
  split at h
  · cases h
    simp only [List.map_cons, List.nodup_cons]
    refine ⟨?_, ?_⟩
    · intro hMem
      rcases List.mem_map.mp hMem with ⟨l, hl, hEq⟩
      have hFilt := (List.mem_filter.mp hl).2
      rw [hEq] at hFilt
      simp at hFilt
    · have hSub : List.Sublist ((c.leases.filter (fun l => l.lane != lane)).map Lease.lane) (c.leases.map Lease.lane) :=
        List.Sublist.map Lease.lane List.filter_sublist
      exact hUniq.sublist hSub
  · simp at h

theorem startJob_blocked_when_lane_busy
    (c : CoordinatorState) (lane : Lane) (existingJob newJob owner : String) (nowMs : Nat)
    (hBusy : c.activeJob lane = some existingJob) :
    startJob c lane newJob owner nowMs = none := by
  simp [startJob, hBusy]

theorem startJob_blocked_by_active_other_lease
    (c : CoordinatorState) (lane : Lane) (existing : Lease)
    (jobId owner : String) (nowMs : Nat)
    (hFind : c.leaseFor lane = some existing)
    (hActive : nowMs < existing.expiresAtMs)
    (hDiff : existing.owner ≠ owner) :
    startJob c lane jobId owner nowMs = none := by
  unfold startJob
  rw [hFind]
  rw [leaseAllows_active_conflict existing owner nowMs hActive hDiff]
  simp

theorem startJob_preserves_other_lanes
    (c c' : CoordinatorState) (lane other : Lane) (jobId owner : String) (nowMs : Nat)
    (hNe : lane ≠ other)
    (h : startJob c lane jobId owner nowMs = some c') :
    c'.activeJob other = c.activeJob other := by
  unfold startJob at h
  split at h
  · cases h
    cases lane <;> cases other <;> first | contradiction | rfl
  · simp at h

theorem startPrint_blocked_when_printer_busy
    (c : CoordinatorState) (s : PrintGateInput) (activeJob : String)
    (hBusy : c.activePrinter = some activeJob) :
    startPrint c s = none := by
  unfold startPrint
  split <;> simp [hBusy]

theorem startPrint_preserves_design_and_slicer_lanes
    (c c' : CoordinatorState) (s : PrintGateInput)
    (h : startPrint c s = some c') :
    c'.activeDesign = c.activeDesign ∧ c'.activeSlicer = c.activeSlicer := by
  unfold startPrint at h
  split at h
  · split at h
    · cases h
      exact ⟨rfl, rfl⟩
    · simp at h
  · simp at h

end BuilderFlow.SafetyGate
