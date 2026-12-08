import { applySalaryRevisions } from "@/lib/salary-revisions";
import { roundPayrollAmount } from "@/lib/payroll-rounding";
import { createFileRoute } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Play, Printer, FileSpreadsheet } from "lucide-react";
import { toast } from "sonner";
import { fmtINR, monthName } from "@/lib/format";
import { exportPayrollRegisterXlsx } from "@/lib/payroll-xlsx";
import { syncSalaryAdvanceRepayments } from "@/lib/advance-sync";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { CommissionSection } from "@/components/commission-section";
import { PasswordConfirmDialog } from "@/components/password-confirm-dialog";

export const Route = createFileRoute("/_app/payroll")({ component: PayrollPage });

const now = new Date();
const monthsList = Array.from({ length: 12 }, (_, i) => i + 1);
const yearsList = [now.getFullYear() - 1, now.getFullYear(), now.getFullYear() + 1];
// Salary amounts are rounded to whole rupees (ROUND). Statutory ESI keeps its ROUNDUP.
const round = roundPayrollAmount;

function PayrollPage() {
  return (
    <Tabs defaultValue="employees" className="space-y-6">
      <TabsList className="no-print">
        <TabsTrigger value="employees">Employees</TabsTrigger>
        <TabsTrigger value="agents">Commission Agents</TabsTrigger>
      </TabsList>
      <TabsContent value="employees"><EmployeePayroll /></TabsContent>
      <TabsContent value="agents"><CommissionSection /></TabsContent>
    </Tabs>
  );
}

function EmployeePayroll() {
  const qc = useQueryClient();
  const [month, setMonth] = useState(now.getMonth() + 1);
  const [year, setYear] = useState(now.getFullYear());
  const [running, setRunning] = useState(false);
  const [pwOpen, setPwOpen] = useState(false);

  const { data: run } = useQuery({
    queryKey: ["payroll_run", month, year],
    queryFn: async () =>
      (await supabase.from("payroll_runs").select("*").eq("month", month).eq("year", year).maybeSingle()).data,
  });

  const { data: slips = [] } = useQuery({
    queryKey: ["payroll_register", run?.id],
    queryFn: async () => {
      if (!run?.id) return [];
      const { data, error } = await supabase
        .from("payslips")
        .select("*, employees(full_name, employee_code, designation, department, pan, bank_account)")
        .eq("payroll_run_id", run.id);
      if (error) throw error;
      return (data ?? []).sort((a: any, b: any) =>
        String(a.employees?.employee_code ?? "").localeCompare(String(b.employees?.employee_code ?? "")),
      );
    },
    enabled: !!run?.id,
  });

  const totals = useMemo(() => {
    const sum = (k: string) => slips.reduce((s: number, p: any) => s + Number(p[k] ?? 0), 0);
    return {
      basic: sum("basic"), hra: sum("hra"), allowances: sum("allowances"),
      gross: sum("gross"), incentive: sum("incentive"), advance: sum("advance"),
      pf: sum("pf"), esi: sum("esi"), tds: sum("tds"),
      total_deductions: sum("total_deductions"), net_pay: sum("net_pay"),
    };
  }, [slips]);

  const generate = async () => {
    setRunning(true);
    try {
      const daysInMonth = new Date(year, month, 0).getDate();
      const monthStart = `${year}-${String(month).padStart(2, "0")}-01`;
      const monthEnd = `${year}-${String(month).padStart(2, "0")}-${String(daysInMonth).padStart(2, "0")}`;

      const { data: rawEmployees, error: ee } = await supabase.from("employees").select("*").or(`status.eq.active,exit_date.gte.${monthStart}`);
      if (ee) throw ee;
      // Use the salary structure (revision) effective for this payroll month
      const employees = await applySalaryRevisions(rawEmployees ?? [], year, month);

      const { data: attendance, error: ae } = await supabase
        .from("attendance").select("employee_id, status, date, hours")
        .gte("date", monthStart).lte("date", monthEnd);
      if (ae) throw ae;

      const { data: leaves, error: le } = await supabase
        .from("leaves").select("employee_id, start_date, end_date")
        .eq("status", "approved")
        .lte("start_date", monthEnd).gte("end_date", monthStart);
      if (le) throw le;

      const { data: allowedRows } = await supabase
        .from("allowed_week_offs").select("employee_id, allowed")
        .eq("year", year).eq("month", month);
      const allowedMap = new Map<string, number>(
        (allowedRows ?? []).map((r: any) => [r.employee_id, Number(r.allowed ?? 0)]),
      );

      const approvedLeaveDates = new Map<string, Set<string>>();
      leaves?.forEach((leave: any) => {
        const start = new Date(`${leave.start_date}T00:00:00`);
        const end = new Date(`${leave.end_date}T00:00:00`);
        for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
          const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
          if (date < monthStart || date > monthEnd) continue;
          const set = approvedLeaveDates.get(leave.employee_id) ?? new Set<string>();
          set.add(date);
          approvedLeaveDates.set(leave.employee_id, set);
        }
      });

      type Counts = {
        presentDates: Set<string>;
        weekOffDates: Set<string>;
        leaveDates: Set<string>;
        halfDates: Set<string>;
      };
      const countsMap = new Map<string, Counts>();
      attendance?.forEach((a: any) => {
        const c = countsMap.get(a.employee_id) ?? {
          presentDates: new Set<string>(),
          weekOffDates: new Set<string>(),
          leaveDates: new Set<string>(),
          halfDates: new Set<string>(),
        };
        if (a.status === "present" || a.status === "tour") c.presentDates.add(a.date);
        else if (a.status === "week-off") c.weekOffDates.add(a.date);
        else if (a.status === "leave") c.leaveDates.add(a.date);
        else if (a.status === "half-day") c.halfDates.add(a.date);
        countsMap.set(a.employee_id, c);
      });

      const { data: existing } = await supabase.from("payroll_runs").select("*").eq("month", month).eq("year", year).maybeSingle();
      let runId = existing?.id;
      const incentiveMap = new Map<string, number>();
      const advanceMap = new Map<string, number>();
      if (!runId) {
        const { data: newRun, error: re } = await supabase.from("payroll_runs").insert({ month, year, status: "draft" }).select().single();
        if (re) throw re;
        runId = newRun.id;
      } else {
        const { data: prev } = await supabase.from("payslips").select("employee_id, incentive, advance").eq("payroll_run_id", runId);
        prev?.forEach((p: any) => {
          incentiveMap.set(p.employee_id, Number(p.incentive ?? 0));
          advanceMap.set(p.employee_id, Number(p.advance ?? 0));
        });
        await supabase.from("payslips").delete().eq("payroll_run_id", runId);
      }

      const slipRows = (employees ?? []).map((e: any) => {
        const c = countsMap.get(e.id) ?? {
          presentDates: new Set<string>(),
          weekOffDates: new Set<string>(),
          leaveDates: new Set<string>(),
          halfDates: new Set<string>(),
        };
        const allowed = allowedMap.has(e.id) ? (allowedMap.get(e.id) ?? 0) : 4;
        const countedWeekOffDates = [...c.weekOffDates].sort().slice(0, allowed);
        const countedWeekOff = countedWeekOffDates.length;
        const remainingAllowed = allowed - countedWeekOff;
        const countedLeaveDates = c.leaveDates.size > 0
          ? [...c.leaveDates].filter((date) => approvedLeaveDates.get(e.id)?.has(date)).sort()
          : [...(approvedLeaveDates.get(e.id) ?? new Set<string>())].sort();
        const paidFullDates = new Set<string>([
          ...c.presentDates,
          ...countedWeekOffDates,
          ...countedLeaveDates,
        ]);
        const payableHalfDays = [...c.halfDates].filter((date) => !paidFullDates.has(date)).length;
        const halfDayCredit = Math.min(remainingAllowed, payableHalfDays / 2);
        const daysWorked = Math.min(daysInMonth, paidFullDates.size + payableHalfDays / 2 + halfDayCredit);
        const ratio = daysWorked / daysInMonth;
        const fullBasic = Number(e.basic_salary);
        // ROUND each earning head to whole rupees, then derive gross/net from the rounded heads
        const basic = round(fullBasic * ratio);
        const hra = round(Number(e.hra) * ratio);
        const allow = round(Number(e.allowances) * ratio);
        const medical = round(Number(e.medical_allowance ?? 0) * ratio);
        const leaveEnc = round(Number(e.leave_encashment ?? 0) * ratio);
        const bonus = round(Number(e.statutory_bonus ?? 0) * ratio);
        const special = round(Number(e.special_allowance ?? 0) * ratio);
        const incentive = round(incentiveMap.get(e.id) ?? 0);
        const advance = round(advanceMap.get(e.id) ?? 0);

        const pfWage = Math.min(25000, basic);
        const employer_pf = e.pf_enabled ? round(pfWage * 0.12) : 0;
        const edli = e.pf_enabled ? round(pfWage * 0.005) : 0;
        const pf_admin_charges = e.pf_enabled ? round(pfWage * 0.005) : 0;
        const employer_esi = e.esi_enabled ? Math.ceil(basic * 0.0325) : 0;

        const gross = basic + hra + allow + medical + leaveEnc + bonus + special;

        const pf = e.pf_enabled ? round(pfWage * 0.12) : 0;
        const esi = e.esi_enabled ? Math.ceil(basic * 0.0075) : 0;
        let tds = 0;
        if (e.tds_enabled) {
          const annual = (gross + incentive) * 12;
          let tax = 0;
          if (annual > 1500000) tax = (annual - 1500000) * 0.30 + 150000;
          else if (annual > 1200000) tax = (annual - 1200000) * 0.20 + 90000;
          else if (annual > 900000) tax = (annual - 900000) * 0.15 + 45000;
          else if (annual > 600000) tax = (annual - 600000) * 0.10 + 15000;
          else if (annual > 300000) tax = (annual - 300000) * 0.05;
          tds = round(Math.max(0, tax / 12));
        }
        const totalDed = pf + esi + tds + advance;
        const net = gross + incentive - totalDed;
        return {
          payroll_run_id: runId, employee_id: e.id,
          basic, hra, allowances: allow, gross,
          medical_allowance: medical, leave_encashment: leaveEnc,
          statutory_bonus: bonus, special_allowance: special,
          incentive, advance,
          pf, esi, tds,
          employer_pf, employer_esi,
          edli, pf_admin_charges,
          total_deductions: totalDed, net_pay: net, days_worked: daysWorked,
        };
      });

      if (slipRows.length) {
        const { error: ie } = await supabase.from("payslips").insert(slipRows);
        if (ie) throw ie;
      }
      const totalNet = slipRows.reduce((s, p) => s + p.net_pay, 0);
      await supabase.from("payroll_runs").update({ total_net: totalNet, status: "processed" }).eq("id", runId);

      // Mirror salary advance deductions into the Advances ledger
      const sync = await syncSalaryAdvanceRepayments(
        month, year,
        slipRows.map((p) => ({ employee_id: p.employee_id as string, advance: p.advance })),
      );
      toast.success(`Payroll generated for ${monthName(month)} ${year}`);
      if (sync.adjusted > 0) toast.success(`${fmtINR(sync.adjusted)} adjusted against outstanding advances`);
      if (sync.unmatched > 0) toast.warning(`${fmtINR(sync.unmatched)} of advance deduction had no matching outstanding advance`);
      qc.invalidateQueries({ queryKey: ["payroll_run", month, year] });
      qc.invalidateQueries({ queryKey: ["payroll_register"] });
      qc.invalidateQueries({ queryKey: ["payroll_runs"] });
      qc.invalidateQueries({ queryKey: ["dashboard-stats"] });
      qc.invalidateQueries({ queryKey: ["advances"] });
      qc.invalidateQueries({ queryKey: ["advance-repayments"] });
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="space-y-6">
      <style>{`
        @media print {
          @page { size: A4 landscape; margin: 10mm; }
          html, body { background: white !important; }
          body * { visibility: hidden !important; }
          .print-area, .print-area * { visibility: visible !important; }
          .print-area { position: absolute !important; left: 0; top: 0; width: 100%; background: white !important; box-shadow: none !important; border: none !important; }
          .print-area table { font-size: 10px; border-collapse: collapse; width: 100%; }
          .print-area th, .print-area td { border: 1px solid var(--print-border) !important; padding: 4px 6px !important; }
          .no-print { display: none !important; }
        }
      `}</style>

      <div className="no-print flex items-end justify-between flex-wrap gap-4">
        <div>
          <h1 className="text-3xl font-bold">Payroll Register</h1>
          <p className="text-sm text-muted-foreground">Generate, review and print month-wise payroll for all employees.</p>
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1.5">
            <Label className="text-xs">Month</Label>
            <Select value={String(month)} onValueChange={(v) => setMonth(Number(v))}>
              <SelectTrigger className="w-36"><SelectValue /></SelectTrigger>
              <SelectContent>{monthsList.map(m => <SelectItem key={m} value={String(m)}>{monthName(m)}</SelectItem>)}</SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs">Year</Label>
            <Select value={String(year)} onValueChange={(v) => setYear(Number(v))}>
              <SelectTrigger className="w-28"><SelectValue /></SelectTrigger>
              <SelectContent>{yearsList.map(y => <SelectItem key={y} value={String(y)}>{y}</SelectItem>)}</SelectContent>
            </Select>
          </div>
          <PasswordConfirmDialog open={pwOpen} onOpenChange={setPwOpen}
            title="Re-run payroll?"
            description={`Payroll for ${monthName(month)} ${year} is already generated. Enter your password to re-generate it.`}
            onConfirmed={generate} />
          <Button onClick={() => (run ? setPwOpen(true) : generate())} disabled={running} className="bg-gradient-primary text-primary-foreground">
            <Play className="h-4 w-4 mr-1" /> {running ? "Processing…" : run ? "Re-run" : "Run payroll"}
          </Button>
          <Button onClick={() => window.print()} variant="outline" disabled={!slips.length}>
            <Printer className="h-4 w-4 mr-1" /> Print
          </Button>
          <Button
            onClick={() => {
              const rows = slips.map((s: any) => ({
                code: s.employees?.employee_code ?? "",
                name: s.employees?.full_name ?? "",
                designation: s.employees?.designation ?? "",
                department: s.employees?.department ?? "",
                days: Number(s.days_worked ?? 0),
                basic: Number(s.basic ?? 0),
                hra: Number(s.hra ?? 0),
                allowances: Number(s.allowances ?? 0),
                medical: Number(s.medical_allowance ?? 0),
                leaveEnc: Number(s.leave_encashment ?? 0),
                bonus: Number(s.statutory_bonus ?? 0),
                special: Number(s.special_allowance ?? 0),
                gross: Number(s.gross ?? 0),
                incentive: Number(s.incentive ?? 0),
                pf: Number(s.pf ?? 0),
                esi: Number(s.esi ?? 0),
                tds: Number(s.tds ?? 0),
                advance: Number(s.advance ?? 0),
                employerPf: Number(s.employer_pf ?? 0),
                employerEsi: Number(s.employer_esi ?? 0),
                edli: Number(s.edli ?? 0),
                pfAdmin: Number(s.pf_admin_charges ?? 0),
                totalDed: Number(s.total_deductions ?? 0),
                netPay: Number(s.net_pay ?? 0),
                pan: s.employees?.pan ?? "",
                bankAc: s.employees?.bank_account ?? "",
              }));
              exportPayrollRegisterXlsx(month, year, rows).catch((e) => toast.error(e?.message ?? "Excel export failed"));
            }}
            variant="outline" disabled={!slips.length}>
            <FileSpreadsheet className="h-4 w-4 mr-1" /> Excel
          </Button>
        </div>
      </div>

      <Card className="bg-gradient-card border-border/60 shadow-elegant print-area">
        <CardHeader>
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div>
              <CardTitle className="text-xl">Payroll Register — {monthName(month)} {year}</CardTitle>
              <div className="text-xs text-muted-foreground mt-1">
                {slips.length} employee{slips.length === 1 ? "" : "s"} · Status: {run?.status ?? "not generated"}
              </div>
            </div>
            <div className="text-right">
              <div className="font-display text-lg font-bold text-gradient">PayPulse</div>
              <div className="text-[10px] uppercase tracking-widest text-muted-foreground">HR & Payroll</div>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          {!run ? (
            <div className="text-center text-muted-foreground py-12">
              No payroll run for {monthName(month)} {year}. Click <strong>Run payroll</strong> to generate.
            </div>
          ) : slips.length === 0 ? (
            <div className="text-center text-muted-foreground py-12">No payslips found for this run.</div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Code</TableHead>
                  <TableHead>Employee</TableHead>
                  <TableHead>Designation</TableHead>
                  <TableHead className="text-right">Days</TableHead>
                  <TableHead className="text-right">Basic</TableHead>
                  <TableHead className="text-right">HRA</TableHead>
                  <TableHead className="text-right">Allow.</TableHead>
                  <TableHead className="text-right">Gross</TableHead>
                  <TableHead className="text-right">Incent.</TableHead>
                  <TableHead className="text-right">PF</TableHead>
                  <TableHead className="text-right">ESI</TableHead>
                  <TableHead className="text-right">TDS</TableHead>
                  <TableHead className="text-right">Adv.</TableHead>
                  <TableHead className="text-right">Total Ded.</TableHead>
                  <TableHead className="text-right">Net Pay</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {slips.map((s: any) => (
                  <TableRow key={s.id}>
                    <TableCell className="font-mono text-xs">{s.employees?.employee_code}</TableCell>
                    <TableCell className="font-medium">{s.employees?.full_name}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">{s.employees?.designation ?? "—"}</TableCell>
                    <TableCell className="text-right">{s.days_worked}</TableCell>
                    <TableCell className="text-right">{fmtINR(s.basic)}</TableCell>
                    <TableCell className="text-right">{fmtINR(s.hra)}</TableCell>
                    <TableCell className="text-right">{fmtINR(Number(s.allowances) + Number(s.medical_allowance ?? 0) + Number(s.special_allowance ?? 0) + Number(s.statutory_bonus ?? 0) + Number(s.leave_encashment ?? 0))}</TableCell>
                    <TableCell className="text-right">{fmtINR(s.gross)}</TableCell>
                    <TableCell className="text-right">{fmtINR(s.incentive ?? 0)}</TableCell>
                    <TableCell className="text-right">{fmtINR(s.pf)}</TableCell>
                    <TableCell className="text-right">{fmtINR(s.esi)}</TableCell>
                    <TableCell className="text-right">{fmtINR(s.tds)}</TableCell>
                    <TableCell className="text-right">{fmtINR(s.advance ?? 0)}</TableCell>
                    <TableCell className="text-right">{fmtINR(s.total_deductions)}</TableCell>
                    <TableCell className="text-right font-semibold text-primary">{fmtINR(s.net_pay)}</TableCell>
                  </TableRow>
                ))}
                <TableRow className="font-semibold bg-muted/40">
                  <TableCell colSpan={4}>Total</TableCell>
                  <TableCell className="text-right">{fmtINR(totals.basic)}</TableCell>
                  <TableCell className="text-right">{fmtINR(totals.hra)}</TableCell>
                  <TableCell className="text-right">{fmtINR(totals.allowances)}</TableCell>
                  <TableCell className="text-right">{fmtINR(totals.gross)}</TableCell>
                  <TableCell className="text-right">{fmtINR(totals.incentive)}</TableCell>
                  <TableCell className="text-right">{fmtINR(totals.pf)}</TableCell>
                  <TableCell className="text-right">{fmtINR(totals.esi)}</TableCell>
                  <TableCell className="text-right">{fmtINR(totals.tds)}</TableCell>
                  <TableCell className="text-right">{fmtINR(totals.advance)}</TableCell>
                  <TableCell className="text-right">{fmtINR(totals.total_deductions)}</TableCell>
                  <TableCell className="text-right text-primary">{fmtINR(totals.net_pay)}</TableCell>
                </TableRow>
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
