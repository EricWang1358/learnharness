import { execFileSync } from "node:child_process";

export function synthesizeWindowsSpeech(file: string) {
	// No user input is interpolated into the PowerShell command.
	const script = `
		$ErrorActionPreference = "Stop"
		Add-Type -AssemblyName System.Speech
		$fmt = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
		$synth = [System.Speech.Synthesis.SpeechSynthesizer]::new()
		try {
			$zh = $synth.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Culture.Name -eq "zh-CN" } | Select-Object -First 1
			if ($zh) {
				$synth.SelectVoice($zh.VoiceInfo.Name)
				$text = "你好，今天我们学习高等数学，这是一段语音输入测试。"
			} else {
				$synth.SelectVoiceByHints([System.Speech.Synthesis.VoiceGender]::NotSet, [System.Speech.Synthesis.VoiceAge]::NotSet, 0, [Globalization.CultureInfo]::GetCultureInfo("en-US"))
				$text = "Hello, we are learning mathematics. This is a microphone test."
			}
			$synth.SetOutputToWaveFile($env:LH_SYNTH_WAV, $fmt)
			$synth.Speak($text)
		} finally { $synth.Dispose() }
	`;
	execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
		windowsHide: true, timeout: 20_000, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, LH_SYNTH_WAV: file },
	});
}
