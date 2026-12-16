import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'dev.dsh.mobile',
  appName: 'DSH Mobile',
  webDir: 'web/dist',
  server: {
    androidScheme: 'https',
    iosScheme: 'capacitor',
  },
  ios: {
    contentInset: 'never',
    allowsLinkPreview: false,
    backgroundColor: '#07090d',
    preferredContentMode: 'mobile',
  },
  android: {
    backgroundColor: '#07090d',
    allowMixedContent: true,
  },
  plugins: {
    Keyboard: {
      resize: 'none',
      resizeOnFullScreen: true,
      style: 'DARK',
    },
    StatusBar: {
      style: 'DARK',
      backgroundColor: '#07090d',
      overlaysWebView: true,
    },
    PushNotifications: {
      presentationOptions: ['badge', 'sound', 'alert'],
    },
    LocalNotifications: {
      smallIcon: 'ic_stat_dsh',
      iconColor: '#22d3ee',
    },
  },
};

export default config;
