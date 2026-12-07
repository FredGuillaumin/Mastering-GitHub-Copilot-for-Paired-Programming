package fr.horlogemeteo;

/**
 * Decodes the temperature / humidity that SwitchBot thermo-hygrometers broadcast over Bluetooth LE
 * (no pairing, no account). Same layout as the open-source pySwitchbot library (Home Assistant):
 * <ul>
 *   <li>service data 0xFD3D: byte 0 = model letter (bit 7 = encrypted flag), byte 2 = battery %,
 *       and on older models bytes 3..5 = temperature / humidity;</li>
 *   <li>manufacturer data 0x0969 (Woan Technology): bytes 0..5 = MAC address,
 *       bytes 8..10 = temperature / humidity on newer firmwares and models.</li>
 * </ul>
 * Temperature / humidity, 3 bytes: b0 bits 3..0 = tenths of °C; b1 bit 7 = sign (1 = positive),
 * bits 6..0 = whole °C; b2 bits 6..0 = humidity %.
 * No Android dependency, so it can be tested on its own.
 */
final class SwitchBotDecoder {
    private SwitchBotDecoder() {}

    static final int MANUFACTURER_ID = 0x0969;

    static final class Reading {
        final String model;
        final double temperature;
        final int humidity;
        final int battery; // -1 when unknown

        Reading(String model, double temperature, int humidity, int battery) {
            this.model = model;
            this.temperature = temperature;
            this.humidity = humidity;
            this.battery = battery;
        }
    }

    /** Friendly model name for a model letter, or null if it is not a thermo-hygrometer. */
    static String modelName(int letter) {
        switch (letter) {
            case 'w': case 'W': return "Indoor/Outdoor Thermo-Hygrometer";
            case 'i': case 'I': return "Meter Plus";
            case 'T': case 't': return "Meter";
            case '4': case 0x14: return "Meter Pro";
            case '5': case 0x15: return "Meter Pro CO2";
            default: return null;
        }
    }

    /** Model letter from the 0xFD3D service data, or -1 when absent. */
    static int modelLetter(byte[] serviceData) {
        return serviceData != null && serviceData.length > 0 ? serviceData[0] & 0x7F : -1;
    }

    /**
     * @param letter model letter (from this advertisement or remembered from an earlier one), -1 if unknown
     * @return the reading, or null when this is not a SwitchBot thermo-hygrometer or carries no measure
     */
    static Reading decode(int letter, byte[] serviceData, byte[] manufacturerData) {
        String model = modelName(letter);
        if (model == null) return null;
        int t0, t1, t2;
        if (manufacturerData != null && manufacturerData.length >= 11) {
            t0 = manufacturerData[8]; t1 = manufacturerData[9]; t2 = manufacturerData[10];
        } else if (serviceData != null && serviceData.length >= 6) {
            t0 = serviceData[3]; t1 = serviceData[4]; t2 = serviceData[5];
        } else {
            return null;
        }
        int battery = serviceData != null && serviceData.length >= 3 ? serviceData[2] & 0x7F : -1;
        int sign = (t1 & 0x80) != 0 ? 1 : -1;
        double temperature = sign * ((t1 & 0x7F) + (t0 & 0x0F) / 10.0);
        int humidity = t2 & 0x7F;
        if (temperature == 0 && humidity == 0) return null; // not measured yet
        return new Reading(model, Math.round(temperature * 10) / 10.0, humidity, battery);
    }
}
