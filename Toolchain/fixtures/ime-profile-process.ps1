param([int]$Owner)
$ErrorActionPreference = 'Stop'
$timer = [Diagnostics.Stopwatch]::StartNew()
while (Get-Process -Id $Owner -ErrorAction SilentlyContinue) {
    $all = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,WorkingSetSize,KernelModeTime,UserModeTime -Filter "Name='chrome.exe' OR Name='msedge.exe' OR Name='chromium.exe'"
    $tree = @{}
    do {
        $old = $tree.Count
        foreach ($item in $all) {
            if ($item.ParentProcessId -eq $Owner -or $tree.ContainsKey($item.ParentProcessId)) {
                $tree[$item.ProcessId] = $item
            }
        }
    } while ($tree.Count -gt $old)
    if ($tree.Count -gt 0) {
        # Only aggregate counters leave this process. CPU deltas exclude newly
        # observed processes and never subtract a process that just exited.
        $delta = 0L; $resident = 0L; $current = @{}
        foreach ($item in $tree.Values) {
            $id = $item.ProcessId
            $current[$id] = [long]$item.KernelModeTime + [long]$item.UserModeTime
            if ($previous -and $previous.ContainsKey($id)) {
                $delta += [Math]::Max(0L, [long]($current[$id] - $previous[$id]))
            }
            $resident += [long]$item.WorkingSetSize
        }
        $previous = $current
        [Console]::WriteLine("$($timer.ElapsedMilliseconds) $delta $resident $($tree.Count)")
    }
    Start-Sleep -Milliseconds 400
}
