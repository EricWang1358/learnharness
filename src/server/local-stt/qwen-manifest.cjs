"use strict";
// One pinned package shared by the installer and the isolated inference worker.
// The CUDA DLLs and model are never bundled into the application installer.
const shared = {
	repo: "cstr/qwen3-asr-1.7b-GGUF", revision: "4ce923c5130a538937b4e692d97f80e92414aea7",
	runtime: {
		folder: "crispasr-windows-x86_64-cuda13",
		url: "https://github.com/CrispStrobe/CrispASR/releases/download/v0.8.61/crispasr-windows-x86_64-cuda13.zip",
		archive: { name: "crispasr-windows-x86_64-cuda13.zip", size: 615309198, sha256: "3de98a08ba70cc2f4ff89faba7c421eda56b12bd042307db2f2483b4cd316009" },
		files: [
			{ name: "crispasr-quantize.exe", size: 145920, sha256: "83083444eb13e06616625c0cd6628fe1f415cadf43ecb444e9c7f8a0c8c477a4" },
			{ name: "crispasr.dll", size: 19377664, sha256: "f576f1631c4c226430c18600ae04f5e62e7ed569b2127a8e19bd903cf360f603" },
			{ name: "crispasr.exe", size: 17445888, sha256: "8ad93016cac9780bf6665af5065d9e8eb6e8d18e2e481f9a5dc57868c5fb2570" },
			{ name: "cublas64_13.dll", size: 50288240, sha256: "5d083083cdd613577496791dd96d00fe3a78c955684b53ca46a8ffa3e0b1e170" },
			{ name: "cublasLt64_13.dll", size: 477896816, sha256: "e1c26671801ecd435baf97c6e9cfe28196cf55005c2039356b48030b09ce5dd5" },
			{ name: "cudart64_13.dll", size: 470640, sha256: "58c509047f9dd1879cf82c6d5375a95c02c7bd295ae6c8362c745c936e2afc31" },
			{ name: "ggml-base.dll", size: 709632, sha256: "da3748bf82a17ca7fccc380ef444cc5e8d2b94d22475062ffd2f1d73d7578668" },
			{ name: "ggml-cpu.dll", size: 1119232, sha256: "d655e7f4ed21ceb1b969fa492277e03a4bb68a5e6d13d16cfe67db310e5795a5" },
			{ name: "ggml-cuda.dll", size: 205784576, sha256: "688a8bbc71ddc1b9cf8a5241f878c88854f12c6017ae45543aad8b299a661514" },
			{ name: "ggml.dll", size: 61440, sha256: "c8ede6594e581239536d46fdcd4d8ce8eb07efd2fc44eb66c36a51c755a216ea" },
			{ name: "LICENSE", size: 1206, sha256: "51b246c135c42131ec3bee3ed9a70284b2559f0516d76c9f617dcddb9e682869" },
			{ name: "THIRD_PARTY_NOTICES.txt", size: 54234, sha256: "7ad088611f61730ea5bcd495db8ed74f3fb77d68653238f3197b480f04b20010" },
			{ name: "whisper.dll", size: 19377664, sha256: "f576f1631c4c226430c18600ae04f5e62e7ed569b2127a8e19bd903cf360f603" },
		],
	},
};

module.exports = {
	...shared,
	id: "qwen3-asr", label: "Qwen3-ASR 1.7B Q8",
	files: [
		{ name: "qwen3-asr-1.7b-q8_0.gguf", size: 2506723200, sha256: "9851ab996591a2d0cb0efb216002764b509c86bd40c95e613d7b65b8e69c8a6e" },
	],
	q4: {
		...shared,
		id: "qwen3-asr-q4", label: "Qwen3-ASR 1.7B Q4_K",
		files: [
			{ name: "qwen3-asr-1.7b-q4_k.gguf", size: 1607208832, sha256: "c63ddb13133829495c8317f5135b2b3a81dd5e4c5f9e3691f5e18c1b87ed8626" },
		],
	},
};
