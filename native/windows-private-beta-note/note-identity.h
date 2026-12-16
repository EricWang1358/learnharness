#ifndef LH_WINDOWS_PRIVATE_BETA_NOTE_IDENTITY_H
#define LH_WINDOWS_PRIVATE_BETA_NOTE_IDENTITY_H

#include "carrier.h"

static inline void lh_note_hex(const uint8_t *bytes, size_t count, char *s) {
    static const char hex[] = "0123456789abcdef";
    for (size_t i = 0; i < count; ++i) {
        s[i * 2] = hex[bytes[i] >> 4];
        s[i * 2 + 1] = hex[bytes[i] & 15U];
    }
    s[count * 2] = '\0';
}

static inline void lh_note_identity(uint64_t volume, const uint8_t file_id[16], LhNoteIdentity *out) {
    uint8_t network_order[8];
    for (unsigned i = 0; i < 8; ++i)
        network_order[i] = (uint8_t)(volume >> ((7U - i) * 8U));
    lh_note_hex(network_order, 8, out->volume);
    lh_note_hex(file_id, 16, out->file_id);
}

#endif
