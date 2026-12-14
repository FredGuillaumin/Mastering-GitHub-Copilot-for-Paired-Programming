package fr.horlogemeteo;

import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothManager;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanFilter;
import android.bluetooth.le.ScanRecord;
import android.bluetooth.le.ScanResult;
import android.bluetooth.le.ScanSettings;
import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelUuid;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Short Bluetooth LE listening windows for SwitchBot thermo-hygrometers: their readings are read
 * from what they broadcast, without connecting to them. The caller must hold the scan permission.
 */
final class BleSensors {

    interface Callback {
        /** JSON: {"sensors":[{id, model, temperature, humidity, battery, rssi}]} or {"error": "..."} */
        void done(String json);
    }

    private static final ParcelUuid SERVICE = ParcelUuid.fromString("0000fd3d-0000-1000-8000-00805f9b34fb");
    /** Model letter per device address: some advertisements carry the measure without the model. */
    private static final Map<String, Integer> knownModels = new HashMap<>();

    private final Handler main = new Handler(Looper.getMainLooper());
    private BluetoothLeScanner scanner;
    private ScanCallback callback;

    boolean isBluetoothOn(Context c) {
        BluetoothManager bm = c.getSystemService(BluetoothManager.class);
        BluetoothAdapter adapter = bm == null ? null : bm.getAdapter();
        return adapter != null && adapter.isEnabled();
    }

    /** Listens for `durationMs`, then calls back once on the main thread. */
    void scan(Context c, long durationMs, Callback done) {
        if (callback != null) { // a window is already open: answer when it closes
            main.postDelayed(() -> scan(c, durationMs, done), durationMs);
            return;
        }
        if (!isBluetoothOn(c)) {
            done.done("{\"error\":\"bluetooth_off\"}");
            return;
        }
        scanner = c.getSystemService(BluetoothManager.class).getAdapter().getBluetoothLeScanner();
        if (scanner == null) {
            done.done("{\"error\":\"bluetooth_off\"}");
            return;
        }
        Map<String, JSONObject> found = new LinkedHashMap<>();
        int[] failure = {0};
        callback = new ScanCallback() {
            @Override
            public void onScanFailed(int errorCode) {
                failure[0] = errorCode; // e.g. 6 = started too often: the page tries again a bit later
            }

            @Override
            public void onScanResult(int type, ScanResult result) {
                record(result, found);
            }

            @Override
            public void onBatchScanResults(List<ScanResult> results) {
                for (ScanResult r : results) record(r, found);
            }
        };
        List<ScanFilter> filters = new ArrayList<>();
        filters.add(new ScanFilter.Builder().setServiceData(SERVICE, new byte[0]).build());
        filters.add(new ScanFilter.Builder().setManufacturerData(SwitchBotDecoder.MANUFACTURER_ID, new byte[0]).build());
        ScanSettings settings = new ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY).build();
        try {
            scanner.startScan(filters, settings, callback);
        } catch (SecurityException | IllegalStateException e) {
            callback = null;
            done.done(error(e));
            return;
        }
        main.postDelayed(() -> {
            try {
                scanner.stopScan(callback);
            } catch (SecurityException | IllegalStateException ignored) {
                // Bluetooth switched off meanwhile
            }
            callback = null;
            JSONArray list = new JSONArray();
            for (JSONObject o : found.values()) list.put(o);
            JSONObject out = new JSONObject();
            try {
                out.put("sensors", list);
                if (list.length() == 0 && failure[0] != 0) out.put("error", "scan_failed_" + failure[0]);
            } catch (JSONException ignored) {
                // cannot happen
            }
            done.done(out.toString());
        }, durationMs);
    }

    private static void record(ScanResult result, Map<String, JSONObject> found) {
        ScanRecord rec = result.getScanRecord();
        if (rec == null || result.getDevice() == null) return;
        String id = result.getDevice().getAddress();
        byte[] service = rec.getServiceData(SERVICE);
        byte[] mfr = rec.getManufacturerSpecificData(SwitchBotDecoder.MANUFACTURER_ID);
        int letter = SwitchBotDecoder.modelLetter(service);
        synchronized (knownModels) {
            if (letter >= 0) knownModels.put(id, letter);
            else letter = knownModels.getOrDefault(id, -1);
        }
        SwitchBotDecoder.Reading r = SwitchBotDecoder.decode(letter, service, mfr);
        if (r == null) return;
        try {
            JSONObject o = new JSONObject();
            o.put("id", id);
            o.put("model", r.model);
            o.put("temperature", r.temperature);
            o.put("humidity", r.humidity);
            if (r.battery >= 0) o.put("battery", r.battery);
            o.put("rssi", result.getRssi());
            found.put(id, o); // latest advertisement wins
        } catch (JSONException ignored) {
            // skip this one
        }
    }

    private static String error(Exception e) {
        JSONObject o = new JSONObject();
        try {
            o.put("error", e.getClass().getSimpleName() + ": " + e.getMessage());
        } catch (JSONException ignored) {
            // cannot happen
        }
        return o.toString();
    }
}
