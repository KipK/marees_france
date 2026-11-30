// This file will manage all data fetching logic for the card.
// Responsibilities include:
// - Fetching tide data, water levels, and coefficients.
// - Handling the _callServiceWithResponse helper.
// - Managing loading states (e.g., _isLoadingWater, _isInitialLoading).
// - Managing data state properties (e.g., _waterLevels, _tideData).
// - Updating device name.

import {
  HomeAssistant,
  MareesFranceCardConfig,
  GetTidesDataResponseData,
  GetWaterLevelsResponseData,
  GetCoefficientsDataResponseData,
  GetWaterTempResponseData,
  GetHarborMinDepthResponseData,
} from "./types";
import { localizeCard } from './localize';
import { toLocalDateString, harborNow } from './utils';

// Interface for the card instance properties and methods DataManager needs.
export interface CardInstanceForDataManager {
  hass: HomeAssistant;
  config: MareesFranceCardConfig;
  _selectedDay: string;
  _waterLevels: GetWaterLevelsResponseData | { error: string } | null;
  _tideData: GetTidesDataResponseData | { error: string } | null;
  _coefficientsData: GetCoefficientsDataResponseData | { error: string } | null;
  _waterTempData: GetWaterTempResponseData | { error: string } | null;
  _harborMinDepth: GetHarborMinDepthResponseData | { error: string } | null;
  _harborTimezone: string | null;
  _dataDay: string;
  _isLoadingWater: boolean;
  _isLoadingTides: boolean;
  _isLoadingCoefficients: boolean;
  _isLoadingWaterTemp: boolean;
  _isLoadingHarborMinDepth: boolean;
  _isInitialLoading: boolean;
  _deviceName: string | null;
  // Potentially requestUpdate if direct state manipulation isn't enough,
  // but @state decorators on the card should handle it.
  requestUpdate: () => void;
}

/** Entity registry entry, as exposed in `hass.entities`. */
interface EntityRegistryDisplayEntry {
  device_id?: string;
  platform?: string;
}

export class DataManager {
  private card: CardInstanceForDataManager;
  private _minDepthDeviceId: string | null = null;
  private _minDepthEntityId: string | null = null;
  private _lastMinDepthState: string | undefined;
  private _requestIds: Record<string, number> = {};

  constructor(cardInstance: CardInstanceForDataManager) {
    this.card = cardInstance;
  }

  /**
   * Fetches all necessary data for the card (water levels, tides, coefficients).
   * Manages loading states on the card instance.
   */
  public async fetchData(): Promise<void> {
    if (!this.card.hass || !this.card.config?.device_id) {
      console.warn('Marees Card (DataManager): Fetch prerequisites not met.');
      this.card._isLoadingWater = false;
      this.card._isLoadingTides = false;
      this.card._isLoadingCoefficients = false;
      this.card._waterLevels = { error: 'Configuration incomplete' };
      this.card._tideData = { error: 'Configuration incomplete' };
      this.card._coefficientsData = { error: 'Configuration incomplete' };
      this.card._harborMinDepth = { error: 'Configuration incomplete' };
      this.card._isInitialLoading = false;
      this.card._isLoadingHarborMinDepth = false;
      this.card.requestUpdate();
      return;
    }

    this.card._isLoadingWater = true;
    this.card._isLoadingTides = true;
    this.card._isLoadingCoefficients = true;
    this.card._isLoadingWaterTemp = true;
    this.card._isLoadingHarborMinDepth = false;
    this.card._waterLevels = null;
    this.card._tideData = null;
    this.card._coefficientsData = null;
    this.card._harborMinDepth = null;
    this.card.requestUpdate(); // Ensure loading states are reflected

    // SHOM dates are harbor local dates: load the time zone before choosing the day.
    if (!(await this.fetchHarborTimezone())) return; // A newer fetchData() took over
    const today = harborNow(this.card._harborTimezone).date;
    this.card._dataDay = today;
    // The default "today" was computed in the browser's time zone, and a day in
    // the past is no longer in the tabs after midnight.
    if (this.card._selectedDay === toLocalDateString() || this.card._selectedDay < today) {
      this.card._selectedDay = today;
    }

    try {
      await Promise.all([
        this.fetchWaterLevels(),
        this.fetchTideData(),
        this.fetchCoefficientsData(),
        this.fetchWaterTemp(),
        this.fetchHarborMinDepth(),
      ]);
    } catch (error) {
      console.error("Marees Card (DataManager): Error during concurrent data fetch", error);
    }
  }

  /**
   * Starts a request of the given kind. The returned function tells whether
   * it is still the latest one: a slower, older response (another day or
   * device) must not overwrite the data of a newer request.
   */
  private beginRequest(kind: string): () => boolean {
    const id = (this._requestIds[kind] ?? 0) + 1;
    this._requestIds[kind] = id;
    return () => this._requestIds[kind] === id;
  }

  /**
   * Calls the specified Marées France websocket command and returns response data.
   */
  private async callWebsocketCommand<T>(
    type: string,
    data: Record<string, unknown>
  ): Promise<T> {
    if (!this.card.hass) {
      throw new Error("Home Assistant object (hass) is not available in DataManager.");
    }

    try {
      // Accessing hass.connection.conn directly as it's part of HomeAssistant type
      const conn = 'conn' in this.card.hass.connection ? this.card.hass.connection.conn : this.card.hass.connection;

      const response = await conn.sendMessagePromise<T>({
        type,
        ...data
      });

      return response;

    } catch (error: unknown) {
      console.error(`Marees Card (DataManager): Error calling websocket command ${type}:`, error);
      if (error instanceof Error) {
        const haError = error as Error & { code?: string | number };
        if (haError.code) {
          throw new Error(`${haError.message} (Code: ${haError.code})`, { cause: error });
        }
        throw haError;
      }
      throw new Error(`Unknown error calling websocket command ${type}`, { cause: error });
    }
  }

  /**
   * Fetches water level data for the selected day on the card instance.
   * Updates loading state and water level data on the card.
   */
  public async fetchWaterLevels(): Promise<void> {
    const isCurrent = this.beginRequest('waterLevels');
    this.card._isLoadingWater = true;
    this.card.requestUpdate();

    if (!this.card.hass || !this.card.config?.device_id || !this.card._selectedDay) {
      this.card._waterLevels = { error: localizeCard('ui.card.marees_france.missing_configuration', this.card.hass) };
      this.card._isLoadingWater = false;
      this.updateInitialLoadingFlag();
      this.card.requestUpdate();
      return;
    }

    try {
      const response = await this.callWebsocketCommand<GetWaterLevelsResponseData>(
        'marees_france/get_water_levels',
        {
          device_id: this.card.config.device_id,
          date: this.card._selectedDay
        }
      );
      if (!isCurrent()) return;

      if (response && typeof response === 'object' && !('error' in response)) {
        this.card._waterLevels = response;
      } else {
        const errorMsg = ('error' in response) ? response.error : 'Invalid data structure from websocket command';
        console.error('Marees Card (DataManager): Invalid data from get_water_levels:', response);
        this.card._waterLevels = { error: typeof errorMsg === 'string' ? errorMsg : 'Invalid data structure' };
      }
    } catch (error: unknown) {
      if (!isCurrent()) return;
      console.error('Marees Card (DataManager): Error calling get_water_levels:', error);
      this.card._waterLevels = { error: error instanceof Error ? error.message : 'Service call failed' };
    } finally {
      if (isCurrent()) {
        this.card._isLoadingWater = false;
        this.updateInitialLoadingFlag();
        this.card.requestUpdate();
      }
    }
  }

  /**
   * Fetches general tide data (for next tide status, etc.).
   * Updates loading state and tide data on the card instance.
   */
  public async fetchTideData(): Promise<void> {
    const isCurrent = this.beginRequest('tides');
    this.card._isLoadingTides = true;
    this.card.requestUpdate();

    if (!this.card.hass || !this.card.config?.device_id) {
      this.card._tideData = { error: localizeCard('ui.card.marees_france.missing_configuration', this.card.hass) };
      this.card._isLoadingTides = false;
      this.updateInitialLoadingFlag();
      this.card.requestUpdate();
      return;
    }

    try {
      const response = await this.callWebsocketCommand<GetTidesDataResponseData>(
        'marees_france/get_tides_data',
        {
          device_id: this.card.config.device_id
        }
      );
      if (!isCurrent()) return;

      if (response && typeof response === 'object' && !('error' in response)) {
        this.card._tideData = response;
      } else {
        const errorMsg = ('error' in response) ? response.error : 'Invalid data structure from websocket command';
        console.error('Marees Card (DataManager): Invalid data from get_tides_data:', response);
        this.card._tideData = { error: typeof errorMsg === 'string' ? errorMsg : 'Invalid data structure' };
      }
    } catch (error: unknown) {
      if (!isCurrent()) return;
      console.error('Marees Card (DataManager): Error calling get_tides_data:', error);
      this.card._tideData = { error: error instanceof Error ? error.message : 'Service call failed' };
    } finally {
      if (isCurrent()) {
        this.card._isLoadingTides = false;
        this.updateInitialLoadingFlag();
        this.card.requestUpdate();
      }
    }
  }

  /**
   * Fetches tide coefficient data for a year starting from the current month.
   * Updates loading state and coefficients data on the card instance.
   */
  public async fetchCoefficientsData(): Promise<void> {
    const isCurrent = this.beginRequest('coefficients');
    this.card._isLoadingCoefficients = true;
    this.card.requestUpdate();

    if (!this.card.hass || !this.card.config?.device_id) {
      this.card._coefficientsData = { error: localizeCard('ui.card.marees_france.missing_configuration', this.card.hass) };
      this.card._isLoadingCoefficients = false;
      this.updateInitialLoadingFlag();
      this.card.requestUpdate();
      return;
    }

    try {
      // First day of the harbor's current month
      const startDateStr = `${harborNow(this.card._harborTimezone).date.slice(0, 8)}01`;

      const response = await this.callWebsocketCommand<GetCoefficientsDataResponseData>(
        'marees_france/get_coefficients_data',
        {
          device_id: this.card.config.device_id,
          date: startDateStr,
          days: 365
        }
      );
      if (!isCurrent()) return;

      if (response && typeof response === 'object' && !('error' in response)) {
        if (Object.keys(response).length === 0) {
          console.warn('Marees Card (DataManager): Received empty coefficient data.');
          this.card._coefficientsData = response; // Still store it, might be valid empty
        } else {
          this.card._coefficientsData = response;
        }
      } else {
        const errorMsg = ('error' in response) ? response.error : 'Invalid data structure from websocket command';
        console.error('Marees Card (DataManager): Invalid data from get_coefficients_data:', response);
        this.card._coefficientsData = { error: typeof errorMsg === 'string' ? errorMsg : 'Invalid data structure' };
      }
    } catch (error: unknown) {
      if (!isCurrent()) return;
      console.error('Marees Card (DataManager): Error calling get_coefficients_data:', error);
      this.card._coefficientsData = { error: error instanceof Error ? error.message : 'Service call failed' };
    } finally {
      if (isCurrent()) {
        this.card._isLoadingCoefficients = false;
        this.updateInitialLoadingFlag();
        this.card.requestUpdate();
      }
    }
  }

  public async fetchWaterTemp(): Promise<void> {
    if (!this.card.config.device_id) return;

    const isCurrent = this.beginRequest('waterTemp');
    this.card._isLoadingWaterTemp = true;
    this.card.requestUpdate();

    try {
      const waterTemp = await this.callWebsocketCommand(
        "marees_france/get_water_temp",
        {
          device_id: this.card.config.device_id,
        }
      );
      if (!isCurrent()) return;
      this.card._waterTempData = waterTemp as GetWaterTempResponseData;
    } catch (error) {
      if (!isCurrent()) return;
      console.error("Error fetching water temperature:", error);
      this.card._waterTempData = { error: (error as Error).message };
    } finally {
      if (isCurrent()) {
        this.card._isLoadingWaterTemp = false;
        this.updateInitialLoadingFlag();
        this.card.requestUpdate();
      }
    }
  }

  public async fetchHarborMinDepth(): Promise<void> {
    if (!this.card.config.device_id) return;
    if (this.card._isLoadingHarborMinDepth) return;

    const isCurrent = this.beginRequest('harborMinDepth');
    this.card._isLoadingHarborMinDepth = true;

    try {
      const harborMinDepth = await this.callWebsocketCommand(
        "marees_france/get_harbor_min_depth",
        {
          device_id: this.card.config.device_id,
        }
      );
      if (!isCurrent()) return;
      this.card._harborMinDepth = harborMinDepth as GetHarborMinDepthResponseData;
    } catch (error) {
      if (!isCurrent()) return;
      console.error("Error fetching harbor Min Depth:", error);
      this.card._harborMinDepth = { error: (error as Error).message };
    } finally {
      if (isCurrent()) {
        this.card._isLoadingHarborMinDepth = false;
        this.updateInitialLoadingFlag();
      }
    }
  }


  /**
   * Loads the harbor's time zone. Falls back to the browser's time zone with
   * an older backend that lacks the command.
   * @returns False if a newer call started meanwhile.
   */
  private async fetchHarborTimezone(): Promise<boolean> {
    const isCurrent = this.beginRequest('harborInfo');
    let timezone: string | null = null;
    try {
      const info = await this.callWebsocketCommand<{ timezone?: string }>(
        'marees_france/get_harbor_info',
        { device_id: this.card.config.device_id }
      );
      timezone = info?.timezone ?? null;
    } catch (error) {
      console.warn('Marees Card (DataManager): Harbor time zone unavailable, using the browser time zone.', error);
    }
    if (!isCurrent()) return false;
    this.card._harborTimezone = timezone;
    return true;
  }

  /**
   * Retries after a tide data error. Once tides load, reloads the other data,
   * which failed for the same reason (e.g. an empty cache right after setup).
   */
  public async retryAfterError(): Promise<void> {
    await this.fetchTideData();
    const tides = this.card._tideData;
    if (tides && !('error' in tides)) {
      await Promise.all([
        this.fetchWaterLevels(),
        this.fetchCoefficientsData(),
        this.fetchWaterTemp(),
        this.fetchHarborMinDepth(),
      ]);
    }
  }

  /**
   * Refetches the harbor min depth only when the device's min-depth number
   * entity changes state. Home Assistant replaces `hass` on every state change
   * of any entity, so refetching each time would flood the backend and redraw
   * the graph constantly. `fetchData()` covers the initial load.
   */
  public refreshHarborMinDepthIfChanged(): void {
    const deviceId = this.card.config?.device_id;
    if (!this.card.hass || !deviceId) return;
    if (deviceId !== this._minDepthDeviceId || !this._minDepthEntityId) {
      this._minDepthDeviceId = deviceId;
      this._minDepthEntityId = this.findMinDepthEntityId(deviceId);
      this._lastMinDepthState = undefined;
      if (!this._minDepthEntityId) return;
    }
    const state = this.card.hass.states[this._minDepthEntityId]?.state;
    if (state === this._lastMinDepthState) return;
    const firstSeen = this._lastMinDepthState === undefined;
    this._lastMinDepthState = state;
    if (!firstSeen) {
      void this.fetchHarborMinDepth();
    }
  }

  private findMinDepthEntityId(deviceId: string): string | null {
    const entities = (this.card.hass.entities ?? {}) as Record<string, EntityRegistryDisplayEntry>;
    for (const [entityId, entry] of Object.entries(entities)) {
      if (
        entityId.startsWith('number.') &&
        entry?.platform === 'marees_france' &&
        entry.device_id === deviceId
      ) {
        return entityId;
      }
    }
    return null;
  }

  private updateInitialLoadingFlag(): void {
    if (this.card._isInitialLoading && !this.card._isLoadingWater && !this.card._isLoadingTides && !this.card._isLoadingCoefficients && !this.card._isLoadingHarborMinDepth && !this.card._isLoadingWaterTemp) {
      this.card._isInitialLoading = false;
      // No need to call this.card.requestUpdate() here as it's called by the fetch methods' finally blocks.
    }
  }

  /**
   * Updates the device name on the card instance based on the device_id in the config.
   */
  public updateDeviceName(): void {
    if (this.card.hass && this.card.config?.device_id) {
      const device = this.card.hass.devices?.[this.card.config.device_id];
      const newName = device?.name ?? null;
      if (newName !== this.card._deviceName) {
        this.card._deviceName = newName;
        this.card.requestUpdate();
      }
    } else if (this.card._deviceName !== null) {
      this.card._deviceName = null;
      this.card.requestUpdate();
    }
  }
}