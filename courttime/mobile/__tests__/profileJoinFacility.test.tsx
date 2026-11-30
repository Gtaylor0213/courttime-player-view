/**
 * Profile → Request a facility → Request to Join.
 *
 * Terms used to open in a second Modal beside the search Modal. iOS refuses to
 * present that while the first is open, so the button appeared to do nothing
 * for any club with Terms & Conditions.
 */
import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { Modal, ScrollView } from 'react-native';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockAuthState = {
  user: { id: 'u1', memberFacilities: [], adminFacilities: [], userType: 'player' },
  facilities: [],
  logout: jest.fn(),
  updateUser: jest.fn(),
};

jest.mock('../src/contexts/AuthContext', () => ({
  useAuth: jest.fn(() => mockAuthState),
}));

jest.mock('expo-router', () => ({
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
}));

jest.mock('expo-image-picker', () => ({}));

jest.mock('../src/utils/reviewPrompt', () => ({ openStoreReviewPage: jest.fn() }));

jest.mock('../src/utils/alert', () => ({ showAlert: jest.fn() }));

import { api } from '../src/api/client';
import { showAlert } from '../src/utils/alert';
import ProfileScreen from '../app/(tabs)/profile';

const TERMS = {
  id: 't1',
  versionNumber: 1,
  contentHtml: '<p>Be nice.</p>',
  publishedAt: '2026-01-01T00:00:00Z',
};
const ACCEPT = 'Accept terms and request to join Fields Club';

let termsResponse: () => Promise<unknown>;
let getSpy: ReturnType<typeof jest.spyOn>;
let postSpy: ReturnType<typeof jest.spyOn>;
let tree: renderer.ReactTestRenderer;

function find(label: string) {
  return tree.root.findAll(
    (n) =>
      (n.props as { accessibilityLabel?: string }).accessibilityLabel === label &&
      ('onPress' in n.props || 'onChangeText' in n.props)
  )[0];
}

async function press(label: string) {
  const node = find(label);
  if (!node) throw new Error(`no control labelled "${label}"`);
  if (node.props.disabled) throw new Error(`"${label}" is disabled`);
  await act(async () => {
    node.props.onPress();
  });
}

function openModals() {
  return tree.root.findAllByType(Modal).filter((m) => m.props.visible);
}

async function openSearch() {
  await act(async () => {
    tree = renderer.create(<ProfileScreen />);
  });
  await press('Request a facility to join');
  await act(async () => {
    find('Search facilities').props.onChangeText('Fields');
  });
}

beforeEach(() => {
  (showAlert as jest.Mock).mockClear();
  termsResponse = () => Promise.resolve({ success: true, data: { terms: TERMS } });
  getSpy = jest.spyOn(api, 'get').mockImplementation(((url: string) => {
    if (url.endsWith('/terms')) return termsResponse();
    if (url.includes('/facilities/search')) {
      return Promise.resolve({ success: true, data: { facilities: [{ id: 'f1', name: 'Fields Club' }] } });
    }
    return Promise.resolve({ success: false });
  }) as never);
  postSpy = jest.spyOn(api, 'post').mockResolvedValue({ success: true } as never);
});

afterEach(() => {
  act(() => tree.unmount());
  getSpy.mockRestore();
  postSpy.mockRestore();
});

describe('Request to Join from Profile', () => {
  it('shows terms in the sheet already open, then sends the accepted request', async () => {
    await openSearch();
    await press('Request to join Fields Club');

    expect(openModals()).toHaveLength(1);
    expect(find(ACCEPT)).toBeTruthy();
    expect(postSpy).not.toHaveBeenCalled();

    const termsScroll = openModals()[0].findAllByType(ScrollView)[0];
    await act(async () => {
      termsScroll.props.onScroll({
        nativeEvent: {
          layoutMeasurement: { height: 100 },
          contentOffset: { y: 400 },
          contentSize: { height: 500 },
        },
      });
    });
    await press('Accept terms and conditions');
    await press(ACCEPT);

    expect(postSpy).toHaveBeenCalledWith('/api/player-profile/u1/request-membership', {
      facilityId: 'f1',
      termsAccepted: true,
    });
    expect(showAlert).toHaveBeenCalledWith('Request Sent', expect.any(String));
    expect(openModals()).toHaveLength(0);
  });

  it('sends straight away when the club has no terms', async () => {
    termsResponse = () => Promise.resolve({ success: true, data: { terms: null } });
    await openSearch();
    await press('Request to join Fields Club');

    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(showAlert).toHaveBeenCalledWith('Request Sent', expect.any(String));
    expect(openModals()).toHaveLength(0);
  });

  it('reports a failed terms load instead of sending without acceptance', async () => {
    termsResponse = () => Promise.resolve({ success: false, error: 'Offline' });
    await openSearch();
    await press('Request to join Fields Club');

    expect(postSpy).not.toHaveBeenCalled();
    expect(showAlert).toHaveBeenCalledWith('Error', 'Offline');
    expect(find('Request to join Fields Club').props.disabled).toBe(false);
  });

  it('ignores terms that arrive after the sheet is closed', async () => {
    let resolveTerms: (v: unknown) => void = () => {};
    termsResponse = () => new Promise((resolve) => { resolveTerms = resolve; });
    await openSearch();
    await press('Request to join Fields Club');
    await press('Close facility search');
    await act(async () => {
      resolveTerms({ success: true, data: { terms: null } });
    });
    expect(postSpy).not.toHaveBeenCalled();

    await press('Request a facility to join');
    expect(find('Search facilities')).toBeTruthy();
    expect(find(ACCEPT)).toBeFalsy();
  });
});
