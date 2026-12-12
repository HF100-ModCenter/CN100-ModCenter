# PowerShell 7, offline only. Use an isolated work directory for generated test identities.
param(
    [Parameter(Mandatory)][string]$Work,
    [string]$Exe = (Join-Path $PSScriptRoot 'ModSubmit.exe')
)
$ErrorActionPreference = 'Stop'
$Exe = (Resolve-Path -LiteralPath $Exe).Path
$sample = Join-Path (Split-Path $Exe) 'sample'
$run = Join-Path $Work ([guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $run
$main = Join-Path $sample 'sky.xmod'
$pair = Join-Path $sample 'sky.client.xmod'
$doc = Join-Path $sample 'sky.json'
$state = Join-Path $run 'author'
$peer = Join-Path $run 'peer'
$backup = Join-Path $run 'author.p8'
function Assert-ModSubmit($Actual, $Expected) {
    if ($Actual -ne $Expected) { throw "Expected $Expected, got $Actual" }
}
function Invoke-ModSubmit([int]$ExpectedCode,[string]$ExpectedStatus,[string[]]$Arguments) {
    $out = & $Exe @Arguments --state $state --mock-store $peer
    Assert-ModSubmit $LASTEXITCODE $ExpectedCode
    if ($out -match '"(receipt|ticket|device|signatureBase64|publicKeyBase64)"') { throw 'Unexpected sensitive field' }
    $result = $out | ConvertFrom-Json
    Assert-ModSubmit $result.offline $true
    Assert-ModSubmit $result.status $ExpectedStatus
    return $result
}
$one = @('submit','--metadata',$doc)
$first = Invoke-ModSubmit 0 approved ($one + @('--simulate','approved'))
Assert-ModSubmit $first.sent 1
$null = Invoke-ModSubmit 0 approved @('status','--id',$first.id)
$two = $one + @('--client',$pair)
$paused = Invoke-ModSubmit 4 paused ($two + @('--pause-after','1'))
$null = Invoke-ModSubmit 2 error @('resume','--metadata',$doc,'--id',$paused.id)
$finish = Invoke-ModSubmit 0 pending @('resume','--metadata',$doc,'--client',$pair,'--id',$paused.id)
Assert-ModSubmit $finish.skipped 1
Assert-ModSubmit $finish.sent 1
$null = Invoke-ModSubmit 5 returned ($one + @('--simulate','returned'))
$null = Invoke-ModSubmit 3 error ($one + @('--simulate','unavailable'))
$null = Invoke-ModSubmit 2 error ($one + @('--client',$main))
$picture = Join-Path $run 'sample.png'
[IO.File]::WriteAllBytes($picture,[Convert]::FromBase64String('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='))
$four = @('--preview',$picture) * 4
$images = Invoke-ModSubmit 0 pending ($two + $four + @('--github'))
Assert-ModSubmit $images.sent 6
$null = Invoke-ModSubmit 2 error ($one + $four + @('--preview',$picture))
Set-Content -LiteralPath $picture -Value '<svg></svg>'
$null = Invoke-ModSubmit 2 error ($one + @('--preview',$picture))
$config = Get-Content -LiteralPath $doc -Raw | ConvertFrom-Json
$config.main = $main
$config.version = '1.1.0'
$update = Join-Path $run 'update.json'
$config | ConvertTo-Json | Set-Content -LiteralPath $update
$null = Invoke-ModSubmit 0 pending @('submit','--metadata',$update)
$config.author = ' '
$config | ConvertTo-Json | Set-Content -LiteralPath $update
$null = Invoke-ModSubmit 2 error @('submit','--metadata',$update)
$large = Join-Path $run 'large.xmod'
$file = [IO.File]::Create($large)
try { $file.SetLength(16MB + 123) } finally { $file.Dispose() }
$before = (Get-FileHash -LiteralPath $large).Hash
$multi = Invoke-ModSubmit 4 paused ($one + @('--main',$large,'--pause-after','1'))
$done = Invoke-ModSubmit 0 pending @('resume','--metadata',$doc,'--main',$large,'--id',$multi.id)
Assert-ModSubmit $done.skipped 1
Assert-ModSubmit $done.sent 1
Assert-ModSubmit (Get-FileHash -LiteralPath $large).Hash $before
$pw = [guid]::NewGuid().ToString('N')
$identity = @($pw,$pw) | & $Exe backup --file $backup --state $state
Assert-ModSubmit $LASTEXITCODE 0
$state = Join-Path $run 'other'
$denied = Invoke-ModSubmit 5 returned ($one + @('--simulate','approved'))
if (-not $denied.reason) { throw 'Missing rejection reason' }
$state = Join-Path $run 'restored'
[guid]::NewGuid().ToString('N') | & $Exe restore --file $backup --state $state
Assert-ModSubmit $LASTEXITCODE 2
$restored = $pw | & $Exe restore --file $backup --state $state
Assert-ModSubmit $LASTEXITCODE 0
Assert-ModSubmit $restored $identity
$null = Invoke-ModSubmit 0 approved ($one + @('--simulate','approved'))
Write-Output 'PASS: single, paired, identity, update, receipt, retry, images, validation, interruptions, backup and recovery.'
