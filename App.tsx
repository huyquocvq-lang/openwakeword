/**
 * Wake-word test screen.
 * Start the pipeline, watch detections roll in.
 */

import React, {useCallback, useEffect, useRef, useState} from 'react';
import {
  ActivityIndicator,
  Animated,
  SafeAreaView,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';

import WakeWordService, {
  WakeWordEvent,
  WakeWordScoreEvent,
} from 'react-native-openwakeword';

type Status = 'idle' | 'starting' | 'listening' | 'stopping' | 'error';

interface LogEntry {
  id: number;
  score: number;
  timestamp: number;
}

const THRESHOLDS = [
  {label: 'V.Low (0.05)', value: 0.05},
  {label: 'Low (0.10)', value: 0.10},
  {label: 'Med (0.30)', value: 0.30},
];

const MAX_LOG = 20;

function formatTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

export default function App(): JSX.Element {
  const [status, setStatus] = useState<Status>('idle');
  const [threshold, setThreshold] = useState<number>(0.05);
  const [count, setCount] = useState<number>(0);
  const [log, setLog] = useState<LogEntry[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Live debug state — updated ~10Hz from native side.
  const [liveScore, setLiveScore] = useState<number>(0);
  const [liveRms, setLiveRms] = useState<number>(0);
  const [ready, setReady] = useState<boolean>(false);
  const [peakScore, setPeakScore] = useState<number>(0);

  const flashAnim = useRef(new Animated.Value(0)).current;
  const pulseAnim = useRef(new Animated.Value(1)).current;
  const idCounter = useRef(0);

  // Pulse animation while listening.
  useEffect(() => {
    if (status !== 'listening') {
      pulseAnim.stopAnimation();
      pulseAnim.setValue(1);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulseAnim, {
          toValue: 1.2,
          duration: 800,
          useNativeDriver: true,
        }),
        Animated.timing(pulseAnim, {
          toValue: 1,
          duration: 800,
          useNativeDriver: true,
        }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [status, pulseAnim]);

  // Subscribe to detection + live-score events on mount.
  useEffect(() => {
    const unsubDetected = WakeWordService.onDetected((event: WakeWordEvent) => {
      setCount(c => c + 1);
      setLog(prev => {
        const next: LogEntry = {
          id: ++idCounter.current,
          score: event.score,
          timestamp: event.timestamp,
        };
        return [next, ...prev].slice(0, MAX_LOG);
      });
      // Flash effect.
      flashAnim.setValue(1);
      Animated.timing(flashAnim, {
        toValue: 0,
        duration: 600,
        useNativeDriver: false,
      }).start();
    });

    const unsubScore = WakeWordService.onScore((event: WakeWordScoreEvent) => {
      setLiveScore(event.score);
      setLiveRms(event.rms);
      setReady(event.ready);
      setPeakScore(prev => (event.score > prev ? event.score : prev));
    });

    return () => {
      unsubDetected();
      unsubScore();
      // Best-effort stop on unmount.
      WakeWordService.stop().catch(() => {});
    };
  }, [flashAnim]);

  const handleStart = useCallback(async () => {
    setErrorMsg(null);
    setStatus('starting');
    setPeakScore(0);
    try {
      const ok = await WakeWordService.start(threshold);
      setStatus(ok ? 'listening' : 'error');
      if (!ok) {
        setErrorMsg('start() returned false');
      }
    } catch (e: any) {
      setStatus('error');
      setErrorMsg(e?.message ?? String(e));
    }
  }, [threshold]);

  const handleStop = useCallback(async () => {
    setStatus('stopping');
    try {
      await WakeWordService.stop();
      setStatus('idle');
    } catch (e: any) {
      setStatus('error');
      setErrorMsg(e?.message ?? String(e));
    }
  }, []);

  const handleClearLog = useCallback(() => {
    setLog([]);
    setCount(0);
    setPeakScore(0);
  }, []);

  const isBusy = status === 'starting' || status === 'stopping';
  const isListening = status === 'listening';

  const flashBg = flashAnim.interpolate({
    inputRange: [0, 1],
    outputRange: ['#0d0d12', '#1f3a1f'],
  });

  return (
    <Animated.View style={[styles.root, {backgroundColor: flashBg}]}>
      <StatusBar barStyle="light-content" backgroundColor="#0d0d12" />
      <SafeAreaView style={styles.safe}>
        <ScrollView contentContainerStyle={styles.container}>
          <Text style={styles.title}>Hey Jarvis</Text>
          <Text style={styles.subtitle}>OpenWakeWord · onnxruntime</Text>

          <View style={styles.indicatorWrap}>
            <Animated.View
              style={[
                styles.indicator,
                {
                  backgroundColor: indicatorColor(status),
                  transform: [{scale: pulseAnim}],
                },
              ]}>
              <Text style={styles.indicatorText}>{statusLabel(status)}</Text>
            </Animated.View>
          </View>

          {errorMsg ? (
            <View style={styles.errorBox}>
              <Text style={styles.errorText}>{errorMsg}</Text>
            </View>
          ) : null}

          <Text style={styles.sectionLabel}>Threshold</Text>
          <View style={styles.row}>
            {THRESHOLDS.map(t => {
              const selected = Math.abs(t.value - threshold) < 0.001;
              return (
                <TouchableOpacity
                  key={t.value}
                  style={[styles.chip, selected && styles.chipSelected]}
                  disabled={isListening || isBusy}
                  onPress={() => setThreshold(t.value)}>
                  <Text
                    style={[
                      styles.chipText,
                      selected && styles.chipTextSelected,
                    ]}>
                    {t.label}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>

          <View style={styles.actionRow}>
            {!isListening ? (
              <TouchableOpacity
                style={[styles.actionBtn, styles.startBtn, isBusy && styles.btnDisabled]}
                disabled={isBusy}
                onPress={handleStart}>
                {isBusy && status === 'starting' ? (
                  <ActivityIndicator color="#fff" />
                ) : (
                  <Text style={styles.actionText}>Start</Text>
                )}
              </TouchableOpacity>
            ) : (
              <TouchableOpacity
                style={[styles.actionBtn, styles.stopBtn, isBusy && styles.btnDisabled]}
                disabled={isBusy}
                onPress={handleStop}>
                {isBusy && status === 'stopping' ? (
                  <ActivityIndicator color="#fff" />
                ) : (
                  <Text style={styles.actionText}>Stop</Text>
                )}
              </TouchableOpacity>
            )}
          </View>

          <View style={styles.statsRow}>
            <View style={styles.statBox}>
              <Text style={styles.statValue}>{count}</Text>
              <Text style={styles.statLabel}>detections</Text>
            </View>
            <View style={styles.statBox}>
              <Text style={styles.statValue}>{threshold.toFixed(2)}</Text>
              <Text style={styles.statLabel}>threshold</Text>
            </View>
            <View style={styles.statBox}>
              <Text style={styles.statValue}>{peakScore.toFixed(3)}</Text>
              <Text style={styles.statLabel}>peak</Text>
            </View>
          </View>

          <View style={styles.liveBox}>
            <View style={styles.liveHeader}>
              <Text style={styles.sectionLabel}>
                Live {ready ? '' : '(warmup)'}
              </Text>
              <Text style={styles.liveScoreText}>
                {liveScore.toFixed(3)}
              </Text>
            </View>

            <Text style={styles.liveRowLabel}>Score</Text>
            <View style={styles.liveBarTrack}>
              <View
                style={[
                  styles.liveBarFillScore,
                  {
                    width: `${Math.min(100, liveScore * 100)}%`,
                    backgroundColor:
                      liveScore >= threshold ? '#22c55e' : '#3b82f6',
                  },
                ]}
              />
              <View
                style={[
                  styles.thresholdMarker,
                  {left: `${Math.min(100, threshold * 100)}%`},
                ]}
              />
            </View>

            <View style={styles.liveRowHeader}>
              <Text style={styles.liveRowLabel}>RMS (mic level)</Text>
              <Text style={styles.liveSmall}>{liveRms.toFixed(4)}</Text>
            </View>
            <View style={styles.liveBarTrack}>
              <View
                style={[
                  styles.liveBarFillRms,
                  {width: `${Math.min(100, liveRms * 400)}%`},
                ]}
              />
            </View>
          </View>

          <View style={styles.logHeader}>
            <Text style={styles.sectionLabel}>Detections</Text>
            <TouchableOpacity onPress={handleClearLog} disabled={log.length === 0}>
              <Text
                style={[
                  styles.clearText,
                  log.length === 0 && {opacity: 0.3},
                ]}>
                Clear
              </Text>
            </TouchableOpacity>
          </View>

          {log.length === 0 ? (
            <Text style={styles.empty}>
              {isListening
                ? 'Listening… say "hey jarvis"'
                : 'Press Start, then say "hey jarvis"'}
            </Text>
          ) : (
            log.map(entry => (
              <View key={entry.id} style={styles.logRow}>
                <Text style={styles.logTime}>{formatTime(entry.timestamp)}</Text>
                <View style={styles.logBarTrack}>
                  <View
                    style={[
                      styles.logBarFill,
                      {width: `${Math.min(100, entry.score * 100)}%`},
                    ]}
                  />
                </View>
                <Text style={styles.logScore}>{entry.score.toFixed(3)}</Text>
              </View>
            ))
          )}
        </ScrollView>
      </SafeAreaView>
    </Animated.View>
  );
}

function statusLabel(s: Status): string {
  switch (s) {
    case 'idle':
      return 'IDLE';
    case 'starting':
      return 'STARTING';
    case 'listening':
      return 'LISTENING';
    case 'stopping':
      return 'STOPPING';
    case 'error':
      return 'ERROR';
  }
}

function indicatorColor(s: Status): string {
  switch (s) {
    case 'listening':
      return '#22c55e';
    case 'starting':
    case 'stopping':
      return '#f59e0b';
    case 'error':
      return '#ef4444';
    case 'idle':
    default:
      return '#3f3f46';
  }
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  safe: {
    flex: 1,
  },
  container: {
    padding: 24,
    paddingBottom: 48,
  },
  title: {
    fontSize: 32,
    fontWeight: '700',
    color: '#fafafa',
    textAlign: 'center',
  },
  subtitle: {
    fontSize: 13,
    color: '#a1a1aa',
    textAlign: 'center',
    marginTop: 4,
    marginBottom: 32,
  },
  indicatorWrap: {
    alignItems: 'center',
    marginBottom: 24,
  },
  indicator: {
    width: 160,
    height: 160,
    borderRadius: 80,
    alignItems: 'center',
    justifyContent: 'center',
  },
  indicatorText: {
    color: '#fff',
    fontWeight: '700',
    fontSize: 16,
    letterSpacing: 1.5,
  },
  errorBox: {
    backgroundColor: '#7f1d1d',
    padding: 12,
    borderRadius: 8,
    marginBottom: 16,
  },
  errorText: {
    color: '#fecaca',
    fontSize: 13,
  },
  sectionLabel: {
    color: '#a1a1aa',
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 1,
    textTransform: 'uppercase',
    marginTop: 8,
    marginBottom: 8,
  },
  row: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 16,
  },
  chip: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 8,
    backgroundColor: '#27272a',
    alignItems: 'center',
  },
  chipSelected: {
    backgroundColor: '#3b82f6',
  },
  chipText: {
    color: '#a1a1aa',
    fontWeight: '600',
  },
  chipTextSelected: {
    color: '#fff',
  },
  actionRow: {
    marginVertical: 8,
  },
  actionBtn: {
    paddingVertical: 16,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  startBtn: {
    backgroundColor: '#22c55e',
  },
  stopBtn: {
    backgroundColor: '#ef4444',
  },
  btnDisabled: {
    opacity: 0.6,
  },
  actionText: {
    color: '#fff',
    fontSize: 18,
    fontWeight: '700',
    letterSpacing: 1,
  },
  statsRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 24,
    marginBottom: 16,
  },
  statBox: {
    flex: 1,
    backgroundColor: '#18181b',
    padding: 12,
    borderRadius: 8,
    alignItems: 'center',
  },
  statValue: {
    color: '#fafafa',
    fontSize: 22,
    fontWeight: '700',
  },
  statLabel: {
    color: '#71717a',
    fontSize: 11,
    marginTop: 2,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  liveBox: {
    backgroundColor: '#18181b',
    padding: 12,
    borderRadius: 8,
    marginBottom: 16,
  },
  liveHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  liveScoreText: {
    color: '#fafafa',
    fontSize: 18,
    fontWeight: '700',
    fontFamily: 'monospace',
  },
  liveRowLabel: {
    color: '#71717a',
    fontSize: 11,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginBottom: 4,
  },
  liveRowHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 12,
  },
  liveSmall: {
    color: '#a1a1aa',
    fontSize: 11,
    fontFamily: 'monospace',
    marginBottom: 4,
  },
  liveBarTrack: {
    height: 10,
    backgroundColor: '#27272a',
    borderRadius: 5,
    overflow: 'hidden',
    position: 'relative',
  },
  liveBarFillScore: {
    height: '100%',
  },
  liveBarFillRms: {
    height: '100%',
    backgroundColor: '#a78bfa',
  },
  thresholdMarker: {
    position: 'absolute',
    top: -2,
    bottom: -2,
    width: 2,
    backgroundColor: '#fbbf24',
  },
  logHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 8,
  },
  clearText: {
    color: '#3b82f6',
    fontSize: 12,
    fontWeight: '600',
  },
  empty: {
    color: '#71717a',
    fontStyle: 'italic',
    textAlign: 'center',
    paddingVertical: 24,
  },
  logRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#27272a',
    gap: 8,
  },
  logTime: {
    color: '#a1a1aa',
    fontSize: 11,
    fontFamily: 'monospace',
    width: 86,
  },
  logBarTrack: {
    flex: 1,
    height: 6,
    backgroundColor: '#27272a',
    borderRadius: 3,
    overflow: 'hidden',
  },
  logBarFill: {
    height: '100%',
    backgroundColor: '#22c55e',
  },
  logScore: {
    color: '#fafafa',
    fontSize: 13,
    fontWeight: '600',
    fontFamily: 'monospace',
    width: 48,
    textAlign: 'right',
  },
});
