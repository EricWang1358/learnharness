"use strict";

/** Qwen3-ASR servers may expose the detector's language envelope on each
 * clip. A custom endpoint can use any model alias. Require the full header,
 * leave literal tags in the transcript and keep the payload verbatim.
 * @param {string} text
 */
function stripQwenHeader(text) {
	return text.replace(/^\s*language[ \t]+[\p{L}][\p{L}\p{M}\d _'().-]{0,48}<asr_text>/u, "");
}

module.exports = { stripQwenHeader };
