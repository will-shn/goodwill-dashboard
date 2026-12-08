# Opens a workbook in Excel (COM), recalculates it, prints the given cells and the number of error cells per sheet.
# Closes without saving. Usage:
#   powershell -ExecutionPolicy Bypass -File tests\recalc_xlsx.ps1 -Path C:\path\model.xlsx -Cells "MSFT_DCF!G13","MSFT_Comps!S20"
param(
  [Parameter(Mandatory = $true)][string]$Path,
  [string[]]$Cells = @()
)
$ErrorActionPreference = "Stop"
$xl = New-Object -ComObject Excel.Application
$xl.Visible = $false
$xl.DisplayAlerts = $false
try {
  $wb = $xl.Workbooks.Open((Resolve-Path $Path).Path, 0, $true)
  $xl.CalculateFull()
  $Cells = @($Cells | ForEach-Object { $_ -split "," } | Where-Object { $_.Trim() } | ForEach-Object { $_.Trim() })
  foreach ($c in $Cells) {
    $parts = $c -split "!", 2
    $sheet = $wb.Worksheets.Item($parts[0].Trim("'"))
    $cell = $sheet.Range($parts[1])
    Write-Output ("{0} = {1}  [{2}]" -f $c, $cell.Value2, $cell.Text)
  }
  foreach ($ws in $wb.Worksheets) {
    $n = 0
    $where = ""
    try {
      $errs = $ws.UsedRange.SpecialCells(-4123, 16)  # formulas that return errors
      $n = $errs.Count
      $where = " at " + $errs.Address(0, 0)
    } catch { $n = 0 }
    Write-Output ("errors {0} = {1}{2}" -f $ws.Name, $n, $where)
  }
  $wb.Close($false)
} finally {
  $xl.Quit()
  [System.Runtime.InteropServices.Marshal]::ReleaseComObject($xl) | Out-Null
}
