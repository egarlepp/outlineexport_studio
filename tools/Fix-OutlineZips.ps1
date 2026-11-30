<#
.SYNOPSIS
  Rewrites Outline Exporter zip files so they extract on Windows without "path too long" errors.

.DESCRIPTION
  For every .zip under -Source, writes a fixed copy under -Destination. The original zips are
  never modified.

  Nested zips (exporter 6.3 and later, where folders follow Outline's page tree):
    - The folder tree is kept. The collection folder and every page and sub-page folder name
      are shortened to 40 characters; a page and the folder holding its sub-pages keep
      matching names. Names that would clash get -2, -3 ... suffixes.
    - Attachments and links are left as they are; they already share one _attachments folder.
    - The _structure.json page-structure file is kept and updated to the new names.

  Flat zips (earlier exports, one folder per page):
    - The collection folder is shortened to 40 characters and document file names to 60
      (the full title is still inside each document).
    - Each document sits directly in the collection folder instead of in its own
      same-named subfolder.
    - All attachments go in one shared _attachments folder, and the image/file links inside
      each document are updated to match, so images keep working.
    - Documents that share a name get -2, -3 ... suffixes instead of overwriting each other.
    - The _structure.json page-structure file, when present, is kept and updated to the new
      document names.

  Fixed zips keep the source folder structure (e.g. timestamped run folders), minus the extra
  folder the exporter creates around each zip.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\Fix-OutlineZips.ps1 -Source "C:\OutlineBackups" -Destination "C:\OutlineFixed"

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\Fix-OutlineZips.ps1 -Source "C:\OutlineBackups\Some Collection.zip" -Destination "C:\OutlineFixed"
#>
param(
  [Parameter(Mandatory = $true)][string]$Source,
  [string]$Destination
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$MaxFolderName = 40
$MaxDocName = 60
$WindowsMaxPath = 259
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
# Matches the per-document subfolder(s) in links like ./_attachments/<Doc-Title>/<id>.png
$LinkPattern = '\./_attachments/(?:[^/"''()<>\s]+/)+'

function Get-ShortName([string]$Name, [int]$Max) {
  if ($Name.Length -gt $Max) {
    $cut = $Name.Substring(0, $Max)
    $boundary = $cut.LastIndexOfAny([char[]]@('-', ' ', '_'))
    if ($boundary -ge [int]($Max / 2)) { $cut = $cut.Substring(0, $boundary) }
    $Name = $cut
  }
  $Name = $Name.TrimEnd('.', ' ', '-', '_')
  if (-not $Name) { $Name = 'untitled' }
  return $Name
}

# $Used is a PowerShell hashtable, so keys compare case-insensitively like Windows file names.
function Get-UniqueName([string]$Base, [string]$Extension, [hashtable]$Used, [string]$Scope) {
  $candidate = $Base
  $n = 2
  while ($Used.ContainsKey($Scope + '|' + $candidate + $Extension)) {
    $candidate = "$Base-$n"
    $n++
  }
  $Used[$Scope + '|' + $candidate + $Extension] = $true
  return $candidate + $Extension
}

function Read-EntryBytes($Entry) {
  $buffer = New-Object System.IO.MemoryStream
  $stream = $Entry.Open()
  try { $stream.CopyTo($buffer) } finally { $stream.Dispose() }
  return , $buffer.ToArray()
}

$sourceItem = Get-Item -LiteralPath $Source
$sourceFull = $sourceItem.FullName.TrimEnd('\', '/')
if (-not $Destination) {
  $base = if ($sourceItem.PSIsContainer) { $sourceFull } else { $sourceItem.DirectoryName.TrimEnd('\', '/') }
  $Destination = $base + '-fixed'
}
$destFull = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Destination).TrimEnd('\', '/')
if ($sourceItem.PSIsContainer -and $destFull -eq $sourceFull) {
  throw "Destination must be a different folder than Source."
}

if ($sourceItem.PSIsContainer) {
  $destPrefix = $destFull + [System.IO.Path]::DirectorySeparatorChar
  $zips = @(Get-ChildItem -LiteralPath $sourceFull -Filter '*.zip' -Recurse -File -ErrorAction SilentlyContinue |
    Where-Object {
      $_.Extension -eq '.zip' -and
      $_.FullName -notmatch '[\\/]_attachments[\\/]' -and
      -not $_.FullName.StartsWith($destPrefix, [System.StringComparison]::OrdinalIgnoreCase)
    } | Sort-Object FullName)
  $sourceRoot = $sourceFull
} else {
  $zips = @($sourceItem)
  $sourceRoot = $sourceItem.DirectoryName.TrimEnd('\', '/')
}

if ($zips.Count -eq 0) {
  Write-Host "No .zip files found under $sourceFull"
  return
}

Write-Host "Fixing $($zips.Count) zip file(s) into $destFull"
Write-Host ""

$originals = @{}
foreach ($z in $zips) { $originals[$z.FullName] = $true }
$usedOutputs = @{}
$fixed = 0
$skipped = 0
$failed = 0
$tooLong = 0

foreach ($zipFile in $zips) {
  $relative = $zipFile.FullName.Substring($sourceRoot.Length).TrimStart('\', '/')
  $reader = $null
  $writer = $null
  $tmpPath = $null
  try {
    $reader = [System.IO.Compression.ZipFile]::OpenRead($zipFile.FullName)
    $entries = @($reader.Entries | Where-Object { $_.Name })

    # Work out where every entry goes. Anything that isn't a document or an attachment means
    # this isn't an Outline Exporter fallback zip, so it is left alone.
    $root = $null
    $layoutProblem = $null
    foreach ($e in $entries) {
      $parts = $e.FullName.Replace('\', '/').Split('/')
      if ($parts.Count -lt 2) { $layoutProblem = "file at top level: $($e.FullName)"; break }
      if ($null -eq $root) { $root = $parts[0] }
      elseif ($parts[0] -ne $root) { $layoutProblem = "more than one top-level folder"; break }
      if ($parts.Count -eq 2 -and $parts[1] -eq '_structure.json') { continue }
      if ([Array]::IndexOf($parts, '_attachments') -lt 1 -and $parts[-1] -notmatch '\.(md|html)$') {
        $layoutProblem = "unexpected file: $($e.FullName)"; break
      }
    }
    if ($layoutProblem) {
      Write-Host "[skipped] $relative" -ForegroundColor Yellow
      Write-Host "          Doesn't look like an Outline Exporter fallback zip ($layoutProblem)."
      $skipped++
      continue
    }

    # Nested zips (exporter 6.3+) keep Outline's page tree as folders, with pages directly in the
    # collection folder and one shared _attachments folder. Flat zips put every page one level
    # down, in its own folder. A page directly in the collection folder means nested.
    $isNested = $false
    foreach ($e in $entries) {
      $parts = $e.FullName.Replace('\', '/').Split('/')
      if ($parts.Count -eq 2 -and $parts[1] -match '\.(md|html)$') { $isNested = $true; break }
    }

    $newRoot = Get-ShortName $root $MaxFolderName
    $usedNames = @{}
    $mappedBases = @{}
    $plan = [System.Collections.Generic.List[object]]::new()
    $docCount = 0
    $attachmentCount = 0
    $renamed = 0
    $longest = 0
    $structureEntry = $null
    foreach ($e in $entries) {
      $parts = $e.FullName.Replace('\', '/').Split('/')
      $fileName = $parts[-1]
      if ($parts.Count -eq 2 -and $fileName -eq '_structure.json') { $structureEntry = $e; continue }
      if ($isNested) {
        if ($parts.Count -ge 3 -and $parts[1] -eq '_attachments') {
          # Attachment names and the folder's depth are unchanged, so the pages' relative links still work.
          $target = "$newRoot/" + (($parts | Select-Object -Skip 1) -join '/')
          $isDoc = $false
          $attachmentCount++
        } else {
          # A page and the folder holding its sub-pages share one name, so both go through the same
          # mapping: the old name within its old parent maps to one short name, unique among siblings.
          $oldScope = $root
          $newScope = $newRoot
          for ($i = 1; $i -lt $parts.Count; $i++) {
            $segment = $parts[$i]
            $extension = ''
            if ($i -eq $parts.Count - 1) {
              $dot = $segment.LastIndexOf('.')
              $extension = $segment.Substring($dot)
              $segment = $segment.Substring(0, $dot)
            }
            $key = "$oldScope|$segment"
            if (-not $mappedBases.ContainsKey($key)) {
              $shortBase = Get-ShortName $segment $MaxFolderName
              $newBase = Get-UniqueName $shortBase '' $usedNames $newScope
              if ($newBase -ne $shortBase) { $renamed++ }
              $mappedBases[$key] = $newBase
            }
            $oldScope = "$oldScope/$segment"
            $newScope = "$newScope/" + $mappedBases[$key] + $extension
          }
          $target = $newScope
          $isDoc = $true
          $docCount++
        }
        if ($target.Length -gt $longest) { $longest = $target.Length }
        $plan.Add([PSCustomObject]@{ Entry = $e; Target = $target; IsDoc = $isDoc; Text = $null; Nested = $true })
        continue
      }
      if ([Array]::IndexOf($parts, '_attachments') -ge 1) {
        $target = "$newRoot/_attachments/$fileName"
        if ($usedNames.ContainsKey($target)) { continue }  # same attachment referenced by several documents
        $usedNames[$target] = $true
        $isDoc = $false
        $attachmentCount++
      } else {
        $dot = $fileName.LastIndexOf('.')
        $extension = $fileName.Substring($dot)
        $shortBase = Get-ShortName $fileName.Substring(0, $dot) $MaxDocName
        $newFile = Get-UniqueName $shortBase $extension $usedNames $newRoot
        if ($newFile -ne ($shortBase + $extension)) { $renamed++ }
        $target = "$newRoot/$newFile"
        $isDoc = $true
        $docCount++
      }
      if ($target.Length -gt $longest) { $longest = $target.Length }
      $plan.Add([PSCustomObject]@{ Entry = $e; Target = $target; IsDoc = $isDoc; Text = $null })
    }

    if ($structureEntry) {
      # Documents are listed in export order, so the Nth use of an old path gets the Nth new name.
      $newPaths = @{}
      foreach ($item in $plan) {
        if (-not $item.IsDoc) { continue }
        $key = $item.Entry.FullName.Replace('\', '/')
        if (-not $newPaths.ContainsKey($key)) { $newPaths[$key] = New-Object 'System.Collections.Generic.Queue[string]' }
        $newPaths[$key].Enqueue($item.Target)
      }
      $structure = $Utf8NoBom.GetString((Read-EntryBytes $structureEntry)) | ConvertFrom-Json
      foreach ($doc in @($structure.documents)) {
        $key = [string]$doc.path
        if ($newPaths.ContainsKey($key) -and $newPaths[$key].Count -gt 0) { $doc.path = $newPaths[$key].Dequeue() }
      }
      $json = ConvertTo-Json -InputObject $structure -Depth 10
      $plan.Add([PSCustomObject]@{ Entry = $structureEntry; Target = "$newRoot/_structure.json"; IsDoc = $false; Text = $json })
    }

    # Mirror the source folder structure, dropping the exporter's extra folder around each zip.
    $outDir = $destFull
    $segments = @($relative.Replace('\', '/').Split('/') | Select-Object -SkipLast 1)
    if ($segments.Count -gt 0 -and $segments[-1] -eq $zipFile.BaseName) {
      $segments = @($segments | Select-Object -SkipLast 1)
    }
    foreach ($segment in $segments) {
      if ($segment) { $outDir = [System.IO.Path]::Combine($outDir, (Get-ShortName $segment $MaxFolderName)) }
    }
    $outName = Get-UniqueName (Get-ShortName $zipFile.BaseName $MaxFolderName) '.zip' $usedOutputs $outDir
    $outPath = [System.IO.Path]::Combine($outDir, $outName)
    if ($originals.ContainsKey($outPath)) { throw "Refusing to overwrite an original zip: $outPath (choose a different -Destination)." }
    $null = [System.IO.Directory]::CreateDirectory($outDir)

    $tmpPath = $outPath + '.tmp'
    if ([System.IO.File]::Exists($tmpPath)) { [System.IO.File]::Delete($tmpPath) }
    $writer = [System.IO.Compression.ZipFile]::Open($tmpPath, [System.IO.Compression.ZipArchiveMode]::Create)
    foreach ($item in $plan) {
      $newEntry = $writer.CreateEntry($item.Target, [System.IO.Compression.CompressionLevel]::Optimal)
      $newEntry.LastWriteTime = $item.Entry.LastWriteTime
      if ($null -ne $item.Text) {
        $bytes = $Utf8NoBom.GetBytes($item.Text)
        $out = $newEntry.Open()
        try { $out.Write($bytes, 0, $bytes.Length) } finally { $out.Dispose() }
      } elseif ($item.IsDoc -and $item.Nested) {
        $in = $item.Entry.Open()
        $out = $newEntry.Open()
        try { $in.CopyTo($out) } finally { $in.Dispose(); $out.Dispose() }
      } elseif ($item.IsDoc) {
        $bytes = Read-EntryBytes $item.Entry
        $text = $Utf8NoBom.GetString($bytes)
        $newText = [regex]::Replace($text, $LinkPattern, './_attachments/')
        if ($newText -cne $text) { $bytes = $Utf8NoBom.GetBytes($newText) }
        $out = $newEntry.Open()
        try { $out.Write($bytes, 0, $bytes.Length) } finally { $out.Dispose() }
      } else {
        $in = $item.Entry.Open()
        $out = $newEntry.Open()
        try { $in.CopyTo($out) } finally { $in.Dispose(); $out.Dispose() }
      }
    }
    $writer.Dispose(); $writer = $null
    $reader.Dispose(); $reader = $null
    if ([System.IO.File]::Exists($outPath)) { [System.IO.File]::Delete($outPath) }
    [System.IO.File]::Move($tmpPath, $outPath)
    $tmpPath = $null

    $extractFolder = $outPath.Substring(0, $outPath.Length - 4)
    $worstCase = $extractFolder.Length + 1 + $longest
    Write-Host "[fixed]   $relative" -ForegroundColor Green
    Write-Host "          -> $outPath"
    $details = "          $docCount document(s), $attachmentCount attachment(s)"
    if ($renamed -gt 0) { $details += ", $renamed name clash(es) resolved with -2/-3 suffixes" }
    if ($isNested) { $details += ", folder structure kept" }
    if ($structureEntry) { $details += ", page structure kept" }
    Write-Host $details
    if ($worstCase -gt $WindowsMaxPath) {
      $tooLong++
      Write-Host "          Warning: extracting next to the fixed zip would still reach $worstCase characters." -ForegroundColor Yellow
      Write-Host "          Extract it to a folder whose path is under $($WindowsMaxPath - 1 - $longest) characters, or use a shorter -Destination."
    }
    $fixed++
  } catch {
    Write-Host "[failed]  $relative" -ForegroundColor Red
    Write-Host "          $($_.Exception.Message)"
    $failed++
  } finally {
    if ($writer) { $writer.Dispose() }
    if ($reader) { $reader.Dispose() }
    if ($tmpPath -and [System.IO.File]::Exists($tmpPath)) { [System.IO.File]::Delete($tmpPath) }
  }
}

Write-Host ""
Write-Host "Done: $fixed fixed, $skipped skipped, $failed failed. Originals were not changed."
if ($tooLong -gt 0) {
  Write-Host "$tooLong fixed zip(s) need a shorter extraction folder - see the warnings above." -ForegroundColor Yellow
}
