import { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { fetchHealth } from '@/lib/api';

type HealthState = 'loading' | 'ok' | 'error';

export function HomeScreen() {
  const [health, setHealth] = useState<HealthState>('loading');

  useEffect(() => {
    fetchHealth()
      .then(() => setHealth('ok'))
      .catch(() => setHealth('error'));
  }, []);

  return (
    <View style={styles.container}>
      <Text style={styles.title}>RecipMe</Text>
      <Text style={styles.subtitle}>Smart recipe manager</Text>
      <Text style={styles.status} accessibilityLabel="API status">
        API: {health === 'loading' ? 'connecting…' : health === 'ok' ? 'connected' : 'unreachable'}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#fff',
    padding: 24,
  },
  title: { fontSize: 28, fontWeight: '700' },
  subtitle: { fontSize: 16, color: '#555', marginTop: 8 },
  status: { fontSize: 14, color: '#888', marginTop: 24 },
});
