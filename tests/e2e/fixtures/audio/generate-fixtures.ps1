param(
    [switch]$AllowOfflineFallback
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..\..\..")).Path
$envSetup = Join-Path $repoRoot "scripts\env-setup.ps1"
if (-not (Test-Path $envSetup)) {
    $envSetup = Join-Path $PSScriptRoot "..\..\..\..\scripts\env-setup.ps1"
}
if (-not (Test-Path $envSetup)) {
    throw "Unable to locate scripts\env-setup.ps1 relative to $PSScriptRoot"
}
. $envSetup | Out-Null

$outDir = $PSScriptRoot
$tempRoot = if ($env:TEMP) { $env:TEMP } else { [System.IO.Path]::GetTempPath() }
$workDir = Join-Path $tempRoot "keyleaf_audio_gen"

if (Test-Path $workDir) {
    Remove-Item -Recurse -Force $workDir
}
New-Item -ItemType Directory -Path $workDir -Force | Out-Null

function Invoke-SapiSpeech {
    param(
        [string]$Text,
        [string]$OutWavPath,
        [int]$Rate = 0
    )
    Add-Type -AssemblyName System.Speech
    $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
    try {
        $synth.Rate = $Rate
        $synth.Volume = 100
        $synth.SetOutputToWaveFile($OutWavPath)
        $synth.Speak($Text)
        $synth.SetOutputToNull()
    } finally {
        $synth.Dispose()
    }
}

function Convert-ToOggOpus16k {
    param(
        [string]$InputPath,
        [string]$OutOggPath
    )
    & ffmpeg -y -v error -i $InputPath -ar 16000 -ac 1 -c:a libopus -b:a 22k -vbr on -frame_duration 20 $OutOggPath
    if ($LASTEXITCODE -ne 0) {
        throw "ffmpeg failed converting $InputPath -> $OutOggPath (exit $LASTEXITCODE)"
    }
}

function Assert-OggFixture {
    param([string]$FilePath)
    $probeJson = & ffprobe -v error -show_entries format=format_name,duration,size -show_entries stream=codec_name,sample_rate,channels -of json $FilePath | Out-String
    if ($LASTEXITCODE -ne 0) {
        throw "ffprobe failed for $FilePath"
    }
    $probe = $probeJson | ConvertFrom-Json
    $stream = $probe.streams[0]
    if ($probe.format.format_name -ne "ogg" -or $stream.codec_name -ne "opus" -or [int]$stream.channels -ne 1) {
        throw "Invalid Ogg Opus metadata for $FilePath : $probeJson"
    }

    $bytes = [System.IO.File]::ReadAllBytes($FilePath)
    if ($bytes.Length -lt 47) {
        throw "Ogg file too small for OpusHead: $FilePath"
    }
    $magic = [System.Text.Encoding]::ASCII.GetString($bytes, 28, 8)
    if ($magic -ne "OpusHead") {
        throw "Missing OpusHead magic at byte 28 in $FilePath (got '$magic')"
    }
    $channels = $bytes[37]
    $inputSampleRate = [System.BitConverter]::ToUInt32($bytes, 40)
    if ($channels -ne 1 -or $inputSampleRate -ne 16000) {
        throw "Unexpected OpusHead params in $FilePath : channels=$channels inputSampleRate=$inputSampleRate"
    }
    Write-Host "[OK] $(Split-Path -Leaf $FilePath): duration=$([math]::Round([double]$probe.format.duration, 2))s size=$($bytes.Length)B channels=$channels inputSampleRate=$inputSampleRate"
}

function Assert-WavFixture {
    param(
        [string]$FilePath,
        [double]$MinDuration = 1.0
    )
    $probeJson = & ffprobe -v error -show_entries format=format_name,duration,size -show_entries stream=codec_name,sample_rate,channels -of json $FilePath | Out-String
    if ($LASTEXITCODE -ne 0) {
        throw "ffprobe failed for $FilePath"
    }
    $probe = $probeJson | ConvertFrom-Json
    $stream = $probe.streams[0]
    $dur = [double]$probe.format.duration
    if ($probe.format.format_name -ne "wav" -or $stream.codec_name -ne "pcm_s16le" -or [int]$stream.sample_rate -ne 16000 -or [int]$stream.channels -ne 1 -or $dur -lt $MinDuration) {
        throw "Invalid WAV metadata for $FilePath : $probeJson"
    }
    Write-Host "[OK] $(Split-Path -Leaf $FilePath): duration=$([math]::Round($dur, 2))s sample_rate=$($stream.sample_rate) channels=$($stream.channels)"
}

try {
    # 1. binary_search_clean.ogg
    $rawBinarySearch = Join-Path $workDir "binary_search.wav"
    Invoke-SapiSpeech -Text "Today we will study binary search. Binary search runs in O of log n time on a sorted array." -OutWavPath $rawBinarySearch
    $binarySearchOgg = Join-Path $outDir "binary_search_clean.ogg"
    Convert-ToOggOpus16k -InputPath $rawBinarySearch -OutOggPath $binarySearchOgg
    Assert-OggFixture $binarySearchOgg

    # 2. silence_room.ogg
    $silenceOgg = Join-Path $outDir "silence_room.ogg"
    & ffmpeg -y -v error -f lavfi -i "anullsrc=r=16000:cl=mono" -t 5 -c:a libopus -b:a 22k -vbr on -frame_duration 20 $silenceOgg
    if ($LASTEXITCODE -ne 0) { throw "ffmpeg failed generating silence_room.ogg" }
    Assert-OggFixture $silenceOgg

    # 3. backtrack_correction.ogg
    $rawBacktrack = Join-Path $workDir "backtrack.wav"
    Invoke-SapiSpeech -Text "Wait, I misspoke, the complexity is O of n log n, not O of n squared." -OutWavPath $rawBacktrack
    $backtrackOgg = Join-Path $outDir "backtrack_correction.ogg"
    Convert-ToOggOpus16k -InputPath $rawBacktrack -OutOggPath $backtrackOgg
    Assert-OggFixture $backtrackOgg

    # 4. cs_lecture_noisy_80hz.wav
    $rawNoisySpeech = Join-Path $workDir "noisy_speech.wav"
    Invoke-SapiSpeech -Text "A red black tree keeps its height logarithmic after every insertion and rotation." -OutWavPath $rawNoisySpeech
    $noisyWav = Join-Path $outDir "cs_lecture_noisy_80hz.wav"
    & ffmpeg -y -v error -i $rawNoisySpeech -f lavfi -i "sine=frequency=80:sample_rate=16000" -f lavfi -i "sine=frequency=60:sample_rate=16000" -filter_complex "[0:a]aresample=16000,aformat=channel_layouts=mono[s];[1:a]volume=0.18[h80];[2:a]volume=0.12[h60];[s][h80][h60]amix=inputs=3:duration=first:normalize=0" -c:a pcm_s16le -ar 16000 -ac 1 $noisyWav
    if ($LASTEXITCODE -ne 0) { throw "ffmpeg failed generating cs_lecture_noisy_80hz.wav" }
    Assert-WavFixture -FilePath $noisyWav -MinDuration 3.0

    # 5. long_continuous_25s.wav (strictly pause-free 25.0s continuous speech)
    $rawLongSpeech = Join-Path $workDir "long_speech.wav"
    $longText = @(
        "In computer science algorithms, balanced search trees maintain logarithmic height across arbitrary insertions and deletions.",
        "When analyzing merge sort, we split the input array recursively into two equal halves and merge sorted subarrays in linear time.",
        "Dynamic programming stores overlapping subproblem solutions in a table so exponential recursion collapses into polynomial complexity.",
        "Graph traversal with breadth first search discovers shortest paths in unweighted graphs using a first in first out queue.",
        "Hash tables achieve constant expected lookup time when the hash function distributes keys uniformly across buckets.",
        "Dijkstra shortest path algorithm relaxes edges greedily using a binary min heap priority queue for non negative edge weights.",
        "Depth first search classifies tree edges, back edges, forward edges, and cross edges to detect directed cycles efficiently."
    ) -join " "
    Invoke-SapiSpeech -Text $longText -OutWavPath $rawLongSpeech -Rate -1
    $longWav = Join-Path $outDir "long_continuous_25s.wav"
    & ffmpeg -y -v error -i $rawLongSpeech -af "aresample=16000,aformat=channel_layouts=mono,silenceremove=stop_periods=-1:stop_duration=0.05:stop_threshold=-40dB,atrim=0:25" -c:a pcm_s16le -ar 16000 -ac 1 $longWav
    if ($LASTEXITCODE -ne 0) { throw "ffmpeg failed generating long_continuous_25s.wav" }
    Assert-WavFixture -FilePath $longWav -MinDuration 24.5

    # 6. vi_en_lecture.ogg
    $viMp3 = Join-Path $workDir "vi_en.mp3"
    $viOgg = Join-Path $outDir "vi_en_lecture.ogg"
    $edgeTtsExe = (Get-Command edge-tts -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1)
    if (-not $edgeTtsExe) {
        $candidate = Join-Path $env:USERPROFILE ".local\bin\edge-tts.exe"
        if (Test-Path $candidate) { $edgeTtsExe = $candidate }
    }

    $edgeOk = $false
    if ($edgeTtsExe) {
        try {
            & $edgeTtsExe --voice "vi-VN-HoaiMyNeural" --text "Hôm nay chúng ta học về Binary Search và cây nhị phân tìm kiếm, độ phức tạp O of log n." --write-media $viMp3
            if ($LASTEXITCODE -eq 0 -and (Test-Path $viMp3)) {
                Convert-ToOggOpus16k -InputPath $viMp3 -OutOggPath $viOgg
                $edgeOk = $true
            }
        } catch {
            Write-Warning "edge-tts failed: $($_.Exception.Message)"
        }
    }

    if (-not $edgeOk) {
        if (-not $AllowOfflineFallback) {
            throw "edge-tts failed or not found for vi_en_lecture.ogg (re-run with -AllowOfflineFallback if offline)"
        }
        if (Test-Path $viOgg) {
            Write-Warning "edge-tts unavailable offline; keeping existing pre-baked vi_en_lecture.ogg"
        } else {
            Write-Warning "edge-tts unavailable offline; synthesizing SAPI phonetic fallback for vi_en_lecture.ogg"
            $viFallbackWav = Join-Path $workDir "vi_fallback.wav"
            Invoke-SapiSpeech -Text "Today we study Binary Search and binary search tree, time complexity O of log n." -OutWavPath $viFallbackWav
            Convert-ToOggOpus16k -InputPath $viFallbackWav -OutOggPath $viOgg
        }
    }
    Assert-OggFixture $viOgg

    Write-Host "All 6 audio fixtures generated and verified successfully."
} finally {
    if (Test-Path $workDir) {
        Remove-Item -Recurse -Force $workDir
    }
}
