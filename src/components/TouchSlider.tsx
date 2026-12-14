import React, { useState } from 'react';
import {
  GestureResponderEvent,
  LayoutChangeEvent,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Colors } from '../theme/colors';

interface TouchSliderProps {
  label: string;
  valueLabel: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  accentColor?: string;
  onChange: (nextValue: number) => void;
}

export const TouchSlider: React.FC<TouchSliderProps> = ({
  label,
  valueLabel,
  value,
  min,
  max,
  step = 0.01,
  accentColor = Colors.cyan,
  onChange,
}) => {
  const [trackWidth, setTrackWidth] = useState(1);

  const updateFromLocationX = (locX: number) => {
    const width = Math.max(1, trackWidth);
    const ratio = Math.min(1, Math.max(0, locX / width));
    const raw = min + ratio * (max - min);
    const stepped = Math.round(raw / step) * step;
    const clamped = Math.min(max, Math.max(min, Number(stepped.toFixed(4))));
    onChange(clamped);
  };

  const onTrackLayout = (e: LayoutChangeEvent) => {
    setTrackWidth(Math.max(1, e.nativeEvent.layout.width));
  };

  const span = Math.max(0.0001, max - min);
  const pct = Math.min(1, Math.max(0, (value - min) / span));
  const thumbLeft = Math.max(0, Math.min(trackWidth - 18, pct * trackWidth - 9));

  return (
    <View style={styles.container}>
      <View style={styles.headerRow}>
        <Text style={styles.label}>{label}</Text>
        <Text style={[styles.valueBadge, { color: accentColor }]}>{valueLabel}</Text>
      </View>
      <View
        style={styles.touchArea}
        onLayout={onTrackLayout}
        onStartShouldSetResponder={() => true}
        onMoveShouldSetResponder={() => true}
        onResponderGrant={(evt: GestureResponderEvent) => {
          updateFromLocationX(evt.nativeEvent.locationX);
        }}
        onResponderMove={(evt: GestureResponderEvent) => {
          updateFromLocationX(evt.nativeEvent.locationX);
        }}
      >
        <View style={styles.trackBg}>
          <View
            style={[
              styles.trackFill,
              { width: `${Math.round(pct * 100)}%`, backgroundColor: accentColor },
            ]}
          />
        </View>
        <View
          pointerEvents="none"
          style={[
            styles.thumb,
            {
              left: thumbLeft,
              borderColor: accentColor,
            },
          ]}
        />
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    marginBottom: 12,
  },
  headerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 6,
  },
  label: {
    color: Colors.textSecondary,
    fontSize: 12,
    fontWeight: '600',
  },
  valueBadge: {
    fontSize: 12,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  touchArea: {
    height: 28,
    justifyContent: 'center',
  },
  trackBg: {
    height: 6,
    borderRadius: 3,
    backgroundColor: Colors.surfaceHighlight,
    overflow: 'hidden',
  },
  trackFill: {
    height: '100%',
    borderRadius: 3,
  },
  thumb: {
    position: 'absolute',
    width: 18,
    height: 18,
    borderRadius: 9,
    backgroundColor: Colors.textPrimary,
    borderWidth: 3,
  },
});
